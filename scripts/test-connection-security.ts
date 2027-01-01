import assert from 'node:assert/strict';
import {
  isLocalOrPrivateHost,
  normalizeBaseUrl,
  PUBLIC_HTTP_ERROR,
  UNSUPPORTED_SCHEME_ERROR,
  validateServerBaseUrl,
} from '../src/lib/connectionSecurity.ts';

// 1. Local & private LAN hosts allowed over HTTP
const allowedHttpLan = [
  'http://localhost:48120',
  'http://127.0.0.1:48120',
  'http://[::1]:48120',
  'http://10.0.0.5:48120',
  'http://10.255.255.1:48120',
  'http://172.16.0.1:48120',
  'http://172.31.255.254:48120',
  'http://192.168.1.50:48120',
  'http://100.64.0.1:48120',
  'http://100.127.255.254:48120',
  'http://studio-pc.local:48120',
  'http://crate.lan:48120',
  'http://desktop.home.arpa:48120',
];

for (const input of allowedHttpLan) {
  const res = validateServerBaseUrl(input);
  assert.equal(res.ok, true, `Expected LAN HTTP URL to pass: ${input}`);
  if (res.ok) {
    assert.equal(res.protocol, 'http:');
    assert.equal(res.isLocal, true);
    assert.equal(res.url, input);
  }
}

// 2. Bare LAN hostnames default to HTTP; bare public domains default to HTTPS
assert.equal(normalizeBaseUrl('192.168.1.50:48120'), 'http://192.168.1.50:48120');
assert.equal(normalizeBaseUrl('localhost:48120'), 'http://localhost:48120');
assert.equal(normalizeBaseUrl('crate.local:48120'), 'http://crate.local:48120');
assert.equal(normalizeBaseUrl('crate.example.com'), 'https://crate.example.com');
assert.equal(normalizeBaseUrl('crate.example.com/'), 'https://crate.example.com');

// 3. Public domains MUST reject plaintext HTTP with the exact user-facing error
const rejectedPublicHttp = [
  'http://crate.example.com',
  'http://crate.example.com:48120',
  'http://8.8.8.8:48120',
  'http://172.15.0.1:48120',
  'http://172.32.0.1:48120',
  'http://100.63.255.254:48120',
  'http://100.128.0.1:48120',
  'http://evil.local.attacker.com',
  'http://192.168.1.1.attacker.com',
];

for (const input of rejectedPublicHttp) {
  const res = validateServerBaseUrl(input);
  assert.equal(res.ok, false, `Expected public HTTP URL to be rejected: ${input}`);
  if (!res.ok) {
    assert.equal(res.error, PUBLIC_HTTP_ERROR, `Unexpected error for ${input}: ${res.error}`);
  }
  assert.equal(normalizeBaseUrl(input), '', `normalizeBaseUrl must return empty for ${input}`);
}

// 4. Public domains accept HTTPS
const allowedPublicHttps = [
  'https://crate.example.com',
  'https://crate.noctis.mywire.org',
  'https://8.8.8.8:8443',
];

for (const input of allowedPublicHttps) {
  const res = validateServerBaseUrl(input);
  assert.equal(res.ok, true, `Expected public HTTPS URL to pass: ${input}`);
  if (res.ok) {
    assert.equal(res.protocol, 'https:');
    assert.equal(res.isLocal, false);
  }
}

// 5. Dangerous / non-HTTP schemes MUST be rejected
const rejectedSchemes = [
  'javascript:alert(1)',
  'JAVASCRIPT:void(0)',
  'file:///etc/passwd',
  'file:/C:/Windows/win.ini',
  'data:text/html,<script>alert(1)</script>',
  'ftp://192.168.1.10:21',
  'ws://192.168.1.10:48120',
];

for (const input of rejectedSchemes) {
  const res = validateServerBaseUrl(input);
  assert.equal(res.ok, false, `Expected dangerous scheme to be rejected: ${input}`);
  if (!res.ok) {
    assert.equal(
      res.error,
      UNSUPPORTED_SCHEME_ERROR,
      `Unexpected scheme error for ${input}: ${res.error}`,
    );
  }
  assert.equal(normalizeBaseUrl(input), '');
}

// 6. Credentials in URL and empty strings are rejected
assert.equal(validateServerBaseUrl('https://user:pass@crate.example.com').ok, false);
assert.equal(validateServerBaseUrl('   ').ok, false);

// 7. Hostname helper sanity checks
assert.equal(isLocalOrPrivateHost('localhost'), true);
assert.equal(isLocalOrPrivateHost('192.168.0.10'), true);
assert.equal(isLocalOrPrivateHost('100.100.10.2'), true);
assert.equal(isLocalOrPrivateHost('crate.example.com'), false);

console.log('test-connection-security: all assertions passed');
