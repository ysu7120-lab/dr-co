// Dr.Co 네이티브 메시징 호스트. 브라우저가 확장의 요청을 받아 이 프로세스를 띄운다(표준 입출력, 앞 4바이트가 길이).
// 하는 일은 하나: 요청을 이 PC 의 Dr.Co 앱(127.0.0.1)에 인증 토큰과 함께 전달하고 응답을 돌려주는 것.
const fs = require("node:fs");
const http = require("node:http");

// 접속 정보 파일 위치: 배치 파일이 넘긴 설정 파일(--config)에서 읽는다(시험에서는 환경 변수로도 준다)
function bridgeFileFromConfig() {
  const i = process.argv.indexOf("--config");
  if (i < 0) return undefined;
  try { return JSON.parse(fs.readFileSync(process.argv[i + 1], "utf8")).bridgeFile; } catch { return undefined; }
}
const bridgeFile = process.env.DRCO_BRIDGE_FILE || bridgeFileFromConfig();
// 브라우저는 호출한 확장의 출처를 첫 인자로 넘긴다(chrome-extension://<id>/)
const caller = process.argv.slice(2).find((a) => /^chrome-extension:\/\//.test(a)) || "";

function readMessage() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let need = null;
    let have = 0;
    process.stdin.on("data", (d) => {
      chunks.push(d);
      have += d.length;
      const buf = Buffer.concat(chunks);
      if (need === null && buf.length >= 4) need = buf.readUInt32LE(0);
      if (need !== null && buf.length >= 4 + need) resolve(JSON.parse(buf.subarray(4, 4 + need).toString("utf8")));
    });
    process.stdin.on("end", () => reject(new Error("입력이 끊겼다")));
  });
}
function reply(obj) {
  const b = Buffer.from(JSON.stringify(obj), "utf8");
  const h = Buffer.alloc(4);
  h.writeUInt32LE(b.length, 0);
  process.stdout.write(Buffer.concat([h, b]));
}

(async () => {
  try {
    const msg = await readMessage();
    const bridge = JSON.parse(fs.readFileSync(bridgeFile, "utf8"));
    const body = JSON.stringify(msg);
    const res = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: bridge.port, path: "/v1/context", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), authorization: `Bearer ${bridge.token}`, "x-drco-caller": caller } }, (r) => {
        let s = "";
        r.on("data", (d) => (s += d));
        r.on("end", () => resolve({ status: r.statusCode, text: s }));
      });
      req.on("error", reject);
      req.setTimeout(5000, () => req.destroy(new Error("앱이 응답하지 않는다")));
      req.end(body);
    });
    reply(res.status === 200 ? { ok: true } : { ok: false, error: `앱이 거부했다(${res.status})` });
  } catch (e) {
    reply({ ok: false, error: String(e && e.message ? e.message : e) });
  }
  process.exit(0);
})();
