import {test} from 'node:test';
import assert from 'node:assert/strict';
import {login} from './auth.js';

test('activation and login preserve the Origin of same-site browser form submissions', async () => {
  for (const path of ['/activate','/login']) {
    const url='https://workspace.example'+path;
    const form=await login(new Request(url),{});
    assert.equal(form.headers.get('Referrer-Policy'),'same-origin');
    for (const origin of ['null','https://another.example']) {
      const rejected=await login(new Request(url,{method:'POST',headers:{Origin:origin}}),{});
      assert.equal(rejected.status,403);
    }
  }
});
