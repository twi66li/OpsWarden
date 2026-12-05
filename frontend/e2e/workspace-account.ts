import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, type APIRequestContext } from '@playwright/test';

export async function signInWorkspace(request: APIRequestContext, prefix: string, password: string) {
  expect(process.env.OPSPILOT_E2E_ISOLATED).toBe('1');
  const root = resolve('..');
  const python = resolve(root, process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python');
  const username = prefix + '_' + randomUUID().slice(0, 12);
  execFileSync(python, ['-m', 'scripts.init_admin', username], {
    cwd: root, env: {...process.env, OPSPILOT_ACCOUNT_PASSWORD: password},
  });
  const response = await request.post('/auth/login', {data: {username, password}});
  expect(response.ok()).toBeTruthy();
  return response.json();
}
