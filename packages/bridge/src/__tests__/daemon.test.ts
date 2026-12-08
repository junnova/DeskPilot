import { describe, expect, it } from 'vitest';
import {
  extractPortFromArgs,
  generateLinuxSystemdService,
  generateMacOsLaunchAgentPlist,
  generateWindowsLauncherScripts,
  parseDaemonArgs,
} from '../daemon.js';

describe('daemon helpers & service generators', () => {
  it('parses daemon subcommands, log lines, and forwarded bridge args', () => {
    expect(parseDaemonArgs(['start', '--tunnel', '--port', '4000'])).toEqual({
      action: 'start',
      bridgeArgs: ['--tunnel', '--port', '4000'],
      lines: 60,
    });
    expect(parseDaemonArgs(['logs', '--lines', '120'])).toEqual({
      action: 'logs',
      bridgeArgs: [],
      lines: 120,
    });
    expect(parseDaemonArgs(['install', '--tunnel', '--ssh-hosts', 'gpu-box'])).toEqual({
      action: 'install',
      bridgeArgs: ['--tunnel', '--ssh-hosts', 'gpu-box'],
      lines: 60,
    });
    expect(extractPortFromArgs(['--tunnel', '--port', '4010'], 3890)).toBe(4010);
    expect(extractPortFromArgs(['--tunnel'], 3890)).toBe(3890);
  });

  it('generates valid macOS LaunchAgent plist', () => {
    const plist = generateMacOsLaunchAgentPlist({
      nodePath: '/usr/local/bin/node',
      cliPath: '/opt/deskpilot/cli.js',
      args: ['--tunnel'],
      cwd: '/Users/demo/project',
      logFile: '/Users/demo/.deskpilot/logs/bridge.log',
      envPath: '/usr/local/bin:/usr/bin',
    });
    expect(plist).toContain('<string>dev.deskpilot.bridge</string>');
    expect(plist).toContain('<string>--tunnel</string>');
    expect(plist).toContain('<key>KeepAlive</key>');
    expect(plist).toContain('<key>RunAtLoad</key>');
  });

  it('generates valid Linux systemd user unit', () => {
    const unit = generateLinuxSystemdService({
      nodePath: '/usr/bin/node',
      cliPath: '/home/demo/deskpilot/cli.js',
      args: ['--tunnel', '--port', '3890'],
      cwd: '/home/demo',
      logFile: '/home/demo/.deskpilot/logs/bridge.log',
      envPath: '/usr/local/bin:/usr/bin',
    });
    expect(unit).toContain('ExecStart=/usr/bin/node /home/demo/deskpilot/cli.js --tunnel --port 3890');
    expect(unit).toContain('Restart=always');
    expect(unit).toContain('WantedBy=default.target');
  });

  it('generates silent Windows cmd & vbs launchers', () => {
    const { cmdContent, vbsContent } = generateWindowsLauncherScripts({
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      cliPath: 'D:\\dev\\deskpilot\\cli.js',
      args: ['--tunnel'],
      cwd: 'D:\\dev\\deskpilot',
      logFile: 'C:\\Users\\demo\\.deskpilot\\logs\\bridge.log',
      cmdPath: 'C:\\Users\\demo\\.deskpilot\\daemon-launch.cmd',
    });
    expect(cmdContent).toContain('"C:\\Program Files\\nodejs\\node.exe"');
    expect(cmdContent).toContain('--tunnel');
    expect(vbsContent).toContain('WScript.Shell');
    expect(vbsContent).toContain(', 0, False');
  });
});
