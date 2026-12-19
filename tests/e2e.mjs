#!/usr/bin/env node
// Node 20+: node --experimental-websocket tests/e2e.mjs <URL> <写真の出力先> [CDPポート]
import fs from 'node:fs/promises';
import path from 'node:path';

const [targetUrl, outputDir, portArg = '9222'] = process.argv.slice(2);
if (!targetUrl || !outputDir) {
  console.error('使い方: node --experimental-websocket tests/e2e.mjs <URL> <写真の出力先> [CDPポート]');
  process.exit(2);
}

const port = Number(portArg);
const checks = [];
const consoleErrors = [];
const exceptions = [];
const externalRequests = [];
let sequence = 0;
let socket;
const pending = new Map();

function check(name, ok, detail = '') {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function getPageSocket() {
  const response = await fetch(`http://127.0.0.1:${port}/json`);
  if (!response.ok) throw new Error(`CDP /json が ${response.status} を返しました`);
  const pages = await response.json();
  const page = pages.find(item => item.type === 'page' && item.webSocketDebuggerUrl);
  if (!page) throw new Error('CDPで接続できるページが見つかりません');
  return page.webSocketDebuggerUrl;
}

async function connect(url) {
  socket = new WebSocket(url);
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') consoleErrors.push(message.params);
    if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params);
    if (message.method === 'Network.requestWillBeSent') {
      const requestUrl = message.params.request.url;
      if (!requestUrl.startsWith('file:') && !requestUrl.startsWith('http://127.0.0.1') && !requestUrl.startsWith('http://localhost')) externalRequests.push(requestUrl);
    }
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
    }
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
}

function cdp(method, params = {}) {
  const id = ++sequence;
  socket.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

async function evaluate(expression, awaitPromise = false) {
  const result = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'Runtime.evaluate failed');
  return result.result?.value;
}

async function wait(ms) { await new Promise(resolve => setTimeout(resolve, ms)); }

async function clickView(view) {
  await evaluate(`document.querySelector('[data-view="${view}"]').click();`);
  await wait(230);
}

async function screenshot(name) {
  await wait(230);
  const result = await cdp('Page.captureScreenshot', { format: 'png', fromSurface: true });
  await fs.writeFile(path.join(outputDir, `${name}.png`), Buffer.from(result.data, 'base64'));
}

async function layoutCheck(label) {
  const result = await evaluate(`(() => {
    const visible = document.querySelector('.view.active');
    const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
    const items = [...visible.querySelectorAll('.hero, .panel, .cards-grid, .section-head')].filter(el => el.offsetParent !== null);
    const rects = items.map(el => ({ name: el.className, r: el.getBoundingClientRect() }));
    const overlaps = [];
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i].r, b = rects[j].r;
      const intersects = a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
      if (intersects && !rects[i].name.includes('cards-grid') && !rects[j].name.includes('cards-grid')) overlaps.push(rects[i].name + ' / ' + rects[j].name);
    }
    return { overflow, overlaps };
  })()`);
  check(`${label}: はみ出しなし`, !result.overflow, result.overflow ? '画面幅を超えています' : '');
  check(`${label}: 主要要素の重なりなし`, result.overlaps.length === 0, result.overlaps.join(', '));
}

async function commonVisualChecks(label) {
  check(`${label}: 画面に英字の文がない`, !(await evaluate(`/[A-Za-z]/.test(document.body.innerText.split('#いのちSOS').join(''))`)));
  check(`${label}: 切り替えの動きが200ms以内`, await evaluate(`parseFloat(getComputedStyle(document.querySelector('.view')).animationDuration) <= 0.2`));
}

async function runScenario(width, height) {
  const label = `${width}×${height}`;
  const prefix = `${width}x${height}`;
  await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false, screenWidth: width, screenHeight: height });
  await cdp('Page.navigate', { url: targetUrl });
  await wait(350);
  await evaluate('localStorage.clear(); location.reload();');
  await wait(350);

  await screenshot(`${prefix}-01-home`);
  check(`${label}: ホームが表示される`, await evaluate(`document.querySelector('#view-home').classList.contains('active')`));
  await commonVisualChecks(label);
  await layoutCheck(`${label} ホーム`);
  if (width >= 900) check(`${label}: 横長画面を2列で使う`, await evaluate(`getComputedStyle(document.querySelector('.home-layout')).gridTemplateColumns.split(' ').length >= 2`));
  if (width <= 760) {
    check(`${label}: 下部タブの文字が14px以上`, await evaluate(`parseFloat(getComputedStyle(document.querySelector('.bottom-nav button')).fontSize) >= 14`));
    check(`${label}: 下部タブのアイコンが24px以上`, await evaluate(`document.querySelector('.bottom-nav svg').getBoundingClientRect().width >= 24`));
    check(`${label} ホーム: 表情アイコンが40px以上`, await evaluate(`(() => { const f = [...document.querySelectorAll('[data-score-key] .face')].find(e => e.getBoundingClientRect().width > 0); return f ? f.getBoundingClientRect().width >= 40 : true; })()`));
  }

  await clickView('checkin');
  await commonVisualChecks(`${label} きょうの調子`);
  check(`${label}: 表情アイコンが40px以上`, await evaluate(`document.querySelector('.face').getBoundingClientRect().width >= 40`));
  await evaluate(`document.querySelectorAll('[data-score-key]').forEach((button, index) => { if (index % 5 === 2) button.click(); }); document.querySelector('[data-value="taken"]').click(); document.querySelector('#checkin-note').value = 'テストの記録';`);
  check(`${label}: きょうの調子の5項目が選べる`, await evaluate(`document.querySelectorAll('.scale-option[aria-pressed="true"]').length === 5`));
  await screenshot(`${prefix}-02-checkin`);
  await evaluate(`document.querySelector('#save-checkin').click()`);
  await wait(230);
  check(`${label}: 保存後にふりかえりへ移動する`, await evaluate(`document.querySelector('#view-reflection').classList.contains('active')`));
  check(`${label}: 保存した記録が一覧に出る`, await evaluate(`document.querySelector('#records-table').textContent.includes('3')`));
  await screenshot(`${prefix}-03-reflection`);
  await commonVisualChecks(`${label} ふりかえり`);
  await layoutCheck(`${label} ふりかえり`);

  await clickView('plan');
  await evaluate(`document.querySelectorAll('.chip').forEach((button, index) => { if (index % 4 === 0) button.click(); }); document.querySelector('[data-note="red"][data-field="self"]').value = '安全な場所にいる'; document.querySelector('[data-note="red"][data-field="others"]').value = 'そばにいてほしい'; document.querySelector('#save-plan').click();`);
  await screenshot(`${prefix}-04-plan`);
  check(`${label}: 信号の計画画面が表示される`, await evaluate(`document.querySelector('#view-plan').classList.contains('active') && document.querySelectorAll('.signal-panel').length === 3`));
  check(`${label}: 保存の知らせが表示される`, await evaluate(`document.querySelector('#toast').classList.contains('show')`));
  if (width <= 760) check(`${label}: 保存の知らせが下部タブに重ならない`, await evaluate(`document.querySelector('#toast').getBoundingClientRect().bottom <= document.querySelector('.bottom-nav').getBoundingClientRect().top`));
  await wait(5000);
  check(`${label}: 保存の知らせが5秒以内に消える（見逃さないよう4.5秒出す）`, await evaluate(`!document.querySelector('#toast').classList.contains('show')`));
  await commonVisualChecks(`${label} 計画`);
  await layoutCheck(`${label} 計画`);

  await clickView('crisis');
  await commonVisualChecks(`${label} いまつらいとき`);
  await screenshot(`${prefix}-05-crisis`);
  check(`${label}: いまつらいときに119がある`, await evaluate(`document.querySelector('.call-119').getAttribute('href') === 'tel:119'`));
  // 全国の相談電話は 2026-12-19 に厚労省と各団体のページで確かめた4つだけ（docs/spec.md）。ほかの番号を足すときは確かめてから、この一覧も直す
  check(`${label}: 相談電話は確かめた4つだけ`, await evaluate(`JSON.stringify([...document.querySelectorAll('#view-crisis .hotline')].map(a=>a.getAttribute('href')))`) === JSON.stringify(['tel:0120279338','tel:0120061338','tel:0120783556','tel:0570064556']));
  check(`${label}: 相談電話の表示と電話先が同じ`, await evaluate(`[...document.querySelectorAll('#view-crisis .hotline')].every(a=>a.getAttribute('href')==='tel:'+a.querySelector('strong').textContent.replace(/-/g,''))`));
  check(`${label}: 相談電話の名前と時間の文言が確かめたとおり`, await evaluate(`JSON.stringify([...document.querySelectorAll('#view-crisis .hotline')].map(a=>a.querySelector('b').textContent+'｜'+a.querySelector('small').innerText.replace(/\\n/g,'／')))`) === JSON.stringify(['よりそいホットライン｜24時間・通話無料','#いのちSOS｜いまは9:00〜22:30（短縮中）・通話無料','いのちの電話｜毎日16:00〜21:00・通話無料／毎月10日は朝8:00〜翌朝8:00','こころの健康相談統一ダイヤル｜お住まいの都道府県の窓口につながります。／受付の時間は地域で違います。／通話料がかかります。／050で始まる電話からはつながりません。']));
  check(`${label}: 相談電話の欄で119を先に案内`, await evaluate(`document.querySelector('.hotline-card p').textContent.startsWith('今すぐ危険があるときは、119へ')`));
  check(`${label}: 確かめた日を表示`, await evaluate(`document.querySelector('.hotline-card').textContent.includes('2026年12月19日に確かめた')`));
  check(`${label}: 確かめていない番号が無い`, await evaluate(`(document.querySelector('#view-crisis').textContent.match(/0(120|570)-?[0-9-]+/g)||[]).every(n=>['0120-279-338','0120-061-338','0120-783-556','0570-064-556'].includes(n))`));
  await layoutCheck(`${label} いまつらいとき`);

  await clickView('settings');
  await commonVisualChecks(`${label} 設定`);
  await screenshot(`${prefix}-06-settings`);
  await evaluate(`document.querySelector('#motion-switch').click();`);
  await clickView('checkin');
  check(`${label}: 動きを減らす設定で切り替え動作がない`, await evaluate(`getComputedStyle(document.querySelector('.view.active')).animationName === 'none'`));
  await clickView('settings');
  check(`${label}: 設定に書き出しボタンがある`, await evaluate(`Boolean(document.querySelector('#export-data'))`));
  await layoutCheck(`${label} 設定`);
}

try {
  await fs.mkdir(outputDir, { recursive: true });
  await connect(await getPageSocket());
  await cdp('Runtime.enable');
  await cdp('Network.enable');
  await cdp('Page.enable');
  await runScenario(390, 844);
  await runScenario(1180, 820);
  check('外部通信を行っていない', externalRequests.length === 0, externalRequests.join(', '));
  check('コンソールエラーがない', consoleErrors.length === 0, `${consoleErrors.length}件`);
  check('例外がない', exceptions.length === 0, `${exceptions.length}件`);
} catch (error) {
  console.error(`テスト実行エラー: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (socket) socket.close();
  const failed = checks.filter(item => !item.ok);
  console.log(`\n結果: ${checks.length - failed.length}/${checks.length} 合格`);
  if (failed.length) {
    console.log('不合格:');
    failed.forEach(item => console.log(`- ${item.name}${item.detail ? ` — ${item.detail}` : ''}`));
    process.exitCode = 1;
  }
}
