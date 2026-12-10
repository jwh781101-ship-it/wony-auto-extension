/**
 * 오프스크린 문서 · PC 프로그램(WonyAutoRunner.exe) 로컬 브리지 클라이언트.
 *
 * 서비스워커는 30초 idle 로 잠들 수 있어, 화면에 보이지 않는 이 문서가
 * `http://127.0.0.1:<포트>` 를 길게 기다리며 폴링하고, 명령이 오면 서비스워커에 넘긴다.
 * 서비스워커는 탭·다운로드를 다룰 수 있으므로 실제 실행은 그쪽이 한다.
 *
 * 주의: 오프스크린 문서는 chrome.runtime 외의 확장 API(chrome.storage 등)를 쓸 수 없다.
 * 그래서 설정·상태는 모두 서비스워커와 메시지로 주고받는다.
 */
import { backoffDelay, bridgeBase, makeBridgeClient, normalizeBridge } from './lib/bridge.js';

let running = true;
let failures = 0;
let port = null;
let currentSettings = { enabled: true, port: 17891 };
let client = makeBridgeClient(bridgeBase(currentSettings.port));
let lastHelloAt = 0;
let lastSettingsAt = 0;
let selfInfo = { id: '', version: '' };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function askWorker(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch {
    return null;
  }
}

async function loadSettings(force = false) {
  if (!force && Date.now() - lastSettingsAt < 15000) return currentSettings;
  const res = await askWorker({ type: 'wat:bridgeSettings' });
  lastSettingsAt = Date.now();
  if (res && res.ok && res.settings) {
    currentSettings = normalizeBridge(res.settings);
    client = makeBridgeClient(bridgeBase(currentSettings.port));
    selfInfo = { id: String(res.id || ''), version: String(res.version || '') };
  }
  return currentSettings;
}

async function markState(patch) {
  await askWorker({ type: 'wat:bridgeState', patch });
}

function keepAlive() {
  try {
    port = chrome.runtime.connect({ name: 'wat:bridge-keepalive' });
    port.onDisconnect.addListener(() => {
      port = null;
      setTimeout(keepAlive, 2000);
    });
    setInterval(() => {
      try {
        if (port) port.postMessage({ t: 'ping', at: Date.now() });
      } catch {
        /* noop */
      }
    }, 20000);
  } catch {
    port = null;
  }
}

function describeSelf() {
  return {
    client: 'wony-auto-extension',
    id: selfInfo.id,
    version: selfInfo.version,
    platform: navigator.platform || '',
  };
}

async function askServiceWorker(command) {
  const response = await askWorker({ type: 'wat:bridgeCommand', command });
  if (response && response.result) return response.result;
  return { status: 'error', message: (response && response.error) || '확장이 결과를 돌려주지 않았습니다' };
}

async function loop() {
  keepAlive();
  while (running) {
    const settings = await loadSettings();
    if (!settings.enabled) {
      await sleep(5000);
      continue;
    }
    try {
      if (Date.now() - lastHelloAt > 60000) {
        const hello = await client.hello(describeSelf());
        if (hello && hello.ok) {
          lastHelloAt = Date.now();
          failures = 0;
          await markState({ connectedAt: new Date().toISOString(), lastError: '' });
        } else if (hello && hello.error) {
          throw new Error(hello.error);
        }
      }
      const data = await client.next(25);
      if (!data || data.ok === false) {
        throw new Error((data && (data.error || data.message)) || '다음 명령을 받지 못했습니다');
      }
      failures = 0;
      await markState({ connectedAt: new Date().toISOString(), lastPollAt: new Date().toISOString(), lastError: '' });
      const command = data.command;
      if (!command) continue;
      const result = await askServiceWorker(command);
      await client.result({ ...result, id: command.id });
    } catch (error) {
      failures += 1;
      const message = String((error && error.message) || error);
      await markState({ lastError: message, lastErrorAt: new Date().toISOString(), connectedAt: '' });
      // PC 프로그램이 꺼져 있으면 연결 거부가 계속되므로 천천히 다시 시도한다.
      await sleep(backoffDelay(failures));
    }
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return undefined;
  if (msg.type === 'wat:bridgeLog') {
    client.log({ id: msg.id, lines: msg.lines || [] }).catch(() => {});
    sendResponse({ ok: true });
    return undefined;
  }
  if (msg.type === 'wat:bridgePing') {
    client
      .ping()
      .then((res) => sendResponse({ ok: Boolean(res && res.ok), data: res }))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }
  return undefined;
});

window.addEventListener('unload', () => {
  running = false;
});

// 진단용: 이 문서가 실제로 실행됐는지 남긴다.
markState({ offscreenBootAt: new Date().toISOString() }).finally(() => {
  loop().catch((error) => {
    markState({ lastError: '오프스크린 시작 오류: ' + String((error && error.message) || error) });
  });
});
