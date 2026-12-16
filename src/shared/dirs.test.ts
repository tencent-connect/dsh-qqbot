import { describe, expect, it } from 'vitest';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { resolveAgentCwd, resolveAllowedRoot, resolvePluginHome } from './dirs.ts';

describe('plugin data root', () => {
  it('keeps the existing home when no separate data directory is requested', () => {
    expect(resolvePluginHome(undefined, '/home/user')).toBe('/home/user/.dsh-qqbot');
    expect(resolvePluginHome('', '/home/user')).toBe('/home/user/.dsh-qqbot');
  });

  it('separates two instances without changing the process home', () => {
    expect(resolvePluginHome('/test/profile-a/qqbot', '/home/user')).toBe('/test/profile-a/qqbot');
    expect(resolvePluginHome('/test/profile-b/qqbot', '/home/user')).toBe('/test/profile-b/qqbot');
  });

  it('rejects a relative directory rather than storing preferences under the launch cwd', () => {
    expect(() => resolvePluginHome('qqbot-data', '/home/user')).toThrow('absolute path');
  });
});

describe('legacy Agent working directory', () => {
  it('resolves an explicit relative directory against the original Host launch directory', () => {
    expect(resolveAgentCwd('./workspace')).toBe(resolve(process.cwd(), 'workspace'));
    expect(resolveAgentCwd('../other/project')).toBe(resolve(process.cwd(), '../other/project'));
  });
  it('preserves absolute paths', () => {
    expect(resolveAgentCwd('/tmp/qq-workspace')).toBe('/tmp/qq-workspace');
    expect(resolveAgentCwd(' /tmp/qq-workspace ')).toBe('/tmp/qq-workspace');
  });
  it('expands a leading ~ to the home directory and keeps ~user literal', () => {
    const home = homedir();
    expect(resolveAgentCwd('~')).toBe(home);
    expect(resolveAgentCwd('~/projects')).toBe(resolve(home, 'projects'));
    // `~/` 之后一律相对家目录，不会被当成绝对路径
    expect(resolveAgentCwd('~//etc')).toBe(resolve(home, 'etc'));
    expect(resolveAgentCwd('~alice/work')).toBe(resolve(process.cwd(), '~alice/work'));
  });
});

describe('allowed roots for the send-file path allowlist', () => {
  it('expands a leading ~ to the home directory', () => {
    const home = homedir();
    expect(resolveAllowedRoot('~')).toBe(home);
    expect(resolveAllowedRoot('~/projects')).toBe(resolve(home, 'projects'));
    expect(resolveAllowedRoot(' ~/projects ')).toBe(resolve(home, 'projects'));
  });
  it('keeps other spellings literal so a missing root still fails closed', () => {
    expect(resolveAllowedRoot('/srv/share')).toBe('/srv/share');
    expect(resolveAllowedRoot('~alice/work')).toBe('~alice/work');
    expect(resolveAllowedRoot('./relative')).toBe('./relative');
  });
});
