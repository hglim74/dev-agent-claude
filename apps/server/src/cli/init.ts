import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateVapidKeys } from '../adapters/notify/web-push.js';
import { generateMasterKey } from '../config/secrets/master-key.js';
import type { AdminIo } from './admin.js';

// 15 5.5절: `devserver init`은 설정·데이터 폴더(700), server.env(600), master.key(600), 세션 키, VAPID 키를 만든다.
// 이미 있는 파일은 덮어쓰지 않는다. 시스템 설치(sudo)는 하지 않는다.

export interface InitOptions {
  homeDir?: string;
  configDir?: string;
  dataRoot?: string;
  publicOrigin?: string;
  systemRepoPath?: string;
  port?: number;
  vapidSubject?: string;
}

export function parseInitArgs(args: string[]): InitOptions {
  const o: InitOptions = {};
  for (let i = 0; i < args.length; i++) {
    const v = args[i + 1];
    switch (args[i]) {
      case '--origin':
        if (v) o.publicOrigin = v;
        i++;
        break;
      case '--data-root':
        if (v) o.dataRoot = v;
        i++;
        break;
      case '--repo':
        if (v) o.systemRepoPath = v;
        i++;
        break;
      case '--port':
        if (v) o.port = Number(v);
        i++;
        break;
      case '--subject':
        if (v) o.vapidSubject = v;
        i++;
        break;
      default:
        break;
    }
  }
  return o;
}

export function runInit(io: AdminIo, o: InitOptions = {}): number {
  const home = o.homeDir ?? os.homedir();
  const configDir = o.configDir ?? path.join(home, '.config', 'devserver');
  const dataRoot = o.dataRoot ?? path.join(home, '.local', 'share', 'devserver');
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(configDir, 0o700);
  fs.mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  fs.chmodSync(dataRoot, 0o700);

  const envFile = path.join(configDir, 'server.env');
  if (fs.existsSync(envFile)) {
    io.out(`건너뜀: server.env가 이미 있습니다(덮어쓰지 않음): ${envFile}`);
  } else {
    const vapid = generateVapidKeys();
    const lines = [
      `PORT=${o.port ?? 8720}`,
      `DATA_ROOT=${dataRoot}`,
      `PUBLIC_ORIGIN=${o.publicOrigin ?? 'https://dev.devcarrot26.com'}`,
      'CLIENT_IP_HEADER=x-forwarded-for',
      'LOG_LEVEL=info',
      `SESSION_SECRET=${randomBytes(32).toString('base64')}`,
      `VAPID_PUBLIC_KEY=${vapid.publicKey}`,
      `VAPID_PRIVATE_KEY=${vapid.privateKey}`,
      `VAPID_SUBJECT=${o.vapidSubject ?? 'mailto:admin@example.com'}`,
      `SYSTEM_REPO_PATH=${o.systemRepoPath ?? path.join(home, 'project', 'dev-agent-claude')}`,
    ];
    fs.writeFileSync(envFile, `${lines.join('\n')}\n`, { flag: 'wx', mode: 0o600 });
    fs.chmodSync(envFile, 0o600);
    io.out(`만들었습니다: ${envFile}`);
    if (!o.vapidSubject) {
      io.out('[사람] server.env의 VAPID_SUBJECT를 관리자 주소(mailto:...)로 고치세요.');
    }
  }

  const keyFile = path.join(configDir, 'master.key');
  if (fs.existsSync(keyFile)) {
    io.out(`건너뜀: master.key가 이미 있습니다(덮어쓰지 않음): ${keyFile}`);
  } else {
    generateMasterKey(keyFile);
    io.out(`만들었습니다: ${keyFile}`);
    io.out('[사람] master.key는 DB 백업과 분리해 따로 보관하세요(SEC-30).');
  }
  io.out('다음: devserver admin create → systemd 서비스 설치(docs/install.md)');
  return 0;
}
