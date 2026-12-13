import fs from 'node:fs';
import path from 'node:path';
import { request, type FullConfig } from '@playwright/test';

// 모든 시험이 쓰는 로그인 상태(storageState)를 한 번 만든다. API로 로그인해 쿠키를 저장한다.
// 화면 로그인 자체는 acc-web-1.spec.ts가 따로 시험한다.

const PORT = Number(process.env.E2E_PORT ?? 8723);
const CTL = `http://127.0.0.1:${Number(process.env.E2E_CTL_PORT ?? PORT + 1)}`;

export default async function globalSetup(config: FullConfig): Promise<void> {
  const base = `http://127.0.0.1:${PORT}`;
  const dir = path.resolve(config.rootDir, '.auth');
  fs.mkdirSync(dir, { recursive: true });
  const api = await request.newContext({ baseURL: base, extraHTTPHeaders: { origin: base } });
  const s = await (await api.post(`${CTL}/ctl/state`)).json();
  const login = await api.post('/api/v1/auth/login', {
    data: { username: s.username, password: s.password },
  });
  if (!login.ok()) throw new Error(`로그인 실패 ${login.status()} ${await login.text()}`);
  const { challengeToken } = await login.json();
  const { code } = await (await api.post(`${CTL}/ctl/totp`)).json();
  const v = await api.post('/api/v1/auth/totp/verify', { data: { challengeToken, code } });
  if (!v.ok()) throw new Error(`TOTP 실패 ${v.status()} ${await v.text()}`);
  await api.storageState({ path: path.join(dir, 'state.json') });
  await api.dispose();
}
