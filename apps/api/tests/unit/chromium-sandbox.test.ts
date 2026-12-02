import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { browserLaunchOptions } from '../../src/pipeline/browser-proxy.js';

// Chromium's sandbox in the API container (the security review of 2026-12-01: the crawler runs any website's JavaScript).
// Under the container's hardening (non-root, cap_drop ALL, no-new-privileges, read-only) the sandbox can only use user
// namespaces, which Docker's default seccomp profile refuses without CAP_SYS_ADMIN. deploy/chromium-seccomp.json is that
// default (Docker 25.0.18, the host's) plus two rules; both compose files name it and activate.sh installs it next to them.
// No Docker runs here: the tests read the files, like deploy-logs.test.ts.
const read = (path: string) => readFileSync(new URL(`../../../../${path}`, import.meta.url), 'utf8');
const code = (text: string) => text.split(/\r?\n/).filter(line => !/^\s*#/.test(line)).join('\n');

type Rule = { names: string[]; action: string; args?: Array<{ index: number; value: number; valueTwo?: number; op: string }>;
  includes?: { caps?: string[] }; excludes?: { caps?: string[]; arches?: string[] }; comment?: string };
const PROFILE = JSON.parse(read('deploy/chromium-seccomp.json')) as { defaultAction: string; syscalls: Rule[] };

const CLONE_NEWNS = 0x20000, CLONE_NEWCGROUP = 0x02000000, CLONE_NEWUTS = 0x04000000, CLONE_NEWIPC = 0x08000000;
const CLONE_NEWUSER = 0x10000000, CLONE_NEWPID = 0x20000000, CLONE_NEWNET = 0x40000000;

describe('Chromium sandbox', () => {
  it('launches every browser with its sandbox and the allowlisted environment', () => {
    const options = browserLaunchOptions();
    expect(options.chromiumSandbox).toBe(true);
    expect(options.headless).toBe(true);
    expect(Object.keys(options.env ?? {}).every(name => !/KEY|SECRET|TOKEN|PASSWORD/i.test(name))).toBe(true);
    // Both launches go through it.
    expect(read('apps/api/src/pipeline/crawler.ts')).toContain('chromium.launch({ ...browserLaunchOptions(),');
    expect(read('apps/api/src/report/pdf.ts')).toContain('chromium.launch(browserLaunchOptions())');
    expect(read('apps/api/src/pipeline/crawler.ts') + read('apps/api/src/report/pdf.ts')).not.toMatch(/no-sandbox|chromiumSandbox: false/);
  });

  it('allows only user, PID and network namespaces, and chroot, on top of Docker\'s default profile', () => {
    expect(PROFILE.defaultAction).toBe('SCMP_ACT_ERRNO');
    const added = PROFILE.syscalls.filter(rule => rule.comment?.startsWith('Chromium sandbox'));
    expect(added.map(rule => rule.names)).toEqual([['clone', 'unshare'], ['chroot']]);
    const [namespaces, chroot] = added;
    // Allowed only when none of the forbidden flags is set: mount, cgroup, UTS and IPC namespaces stay refused.
    expect(namespaces!.args).toEqual([{ index: 0, value: CLONE_NEWNS | CLONE_NEWCGROUP | CLONE_NEWUTS | CLONE_NEWIPC, valueTwo: 0,
      op: 'SCMP_CMP_MASKED_EQ' }]);
    for (const allowed of [CLONE_NEWUSER, CLONE_NEWPID, CLONE_NEWNET]) expect(namespaces!.args![0]!.value & allowed).toBe(0);
    expect(chroot!.args).toBeUndefined();
    // Nothing else is granted beyond Docker's default: what needs CAP_SYS_ADMIN still needs it (the container has none).
    const unconditional = new Set(PROFILE.syscalls.filter(rule => rule.action === 'SCMP_ACT_ALLOW' && !rule.includes && !rule.args)
      .flatMap(rule => rule.names));
    for (const name of ['mount', 'umount2', 'setns', 'pivot_root', 'bpf', 'clone3', 'open_tree', 'move_mount', 'fsopen', 'ptrace'])
      expect(unconditional.has(name), name).toBe(false);
    expect(PROFILE.syscalls.find(rule => rule.names.includes('clone3') && rule.action === 'SCMP_ACT_ERRNO')).toBeDefined();
  });

  it('keeps the container\'s hardening and names the profile in both compose files', () => {
    for (const [file, service, profile] of [['compose.yaml', 'api', './deploy/chromium-seccomp.json'],
      ['deploy/pilot/compose.pilot.yaml', 'api-pilot', './chromium-seccomp.json']] as const) {
      const text = code(read(file));
      // The service's own block: from its key to the next service or top-level key.
      const start = text.indexOf(`\n  ${service}:\n`);
      expect(start, file).toBeGreaterThan(0);
      const rest = text.slice(start + 1);
      const block = rest.slice(0, rest.slice(1).search(/\n {0,2}[a-z][\w-]*:\n/) + 1);
      expect(block, file).toMatch(/\n {4}read_only: true\n/);
      expect(block, file).toMatch(/\n {4}security_opt:\n {6}- no-new-privileges:true\n {6}- seccomp=(\S+)\n {4}cap_drop:\n {6}- ALL\n/);
      expect(block.match(/- seccomp=(\S+)/)![1], file).toBe(profile);
      expect(block, file).toMatch(/- \/tmp:rw,noexec,nosuid,size=\d+m/);
      expect(block, file).not.toMatch(/privileged|cap_add|SYS_ADMIN|unconfined|\n {4}user:/);
    }
    // The image runs as the unprivileged user the compose files rely on.
    expect(read('Dockerfile')).toMatch(/^USER node$/m);
  });

  it('ships the profile in the payload and installs it where each compose file looks, before compose reads it', () => {
    expect(read('Dockerfile')).toMatch(/^COPY deploy\/chromium-seccomp\.json \.\/deploy-payload\/$/m);
    const script = code(read('deploy/activate.sh'));
    const pilotInstall = script.indexOf('install -m 0644 "$payload/chromium-seccomp.json" "$pilot/chromium-seccomp.json"');
    const prodInstall = script.indexOf('install -m 0644 "$payload/chromium-seccomp.json" "$root/deploy/chromium-seccomp.json"');
    expect(pilotInstall).toBeGreaterThan(0);
    expect(prodInstall).toBeGreaterThan(0);
    expect(pilotInstall).toBeLessThan(script.indexOf('docker compose -f compose.pilot.yaml'));
    expect(prodInstall).toBeLessThan(script.indexOf('docker compose "${files[@]}"'));
    // Production's install runs after the pilot branch has exited.
    expect(prodInstall).toBeGreaterThan(script.indexOf('exit 0'));
  });
});
