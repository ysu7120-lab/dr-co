import { openMap } from "../src/index.js";
import { redactSecretsDetailed } from "@drco/workspace";
const db = openMap(process.argv[2] as string);
let changed = 0, endMarks = 0, beginMarks = 0, scanned = 0;
for (const r of db.prepare("SELECT text FROM chunks").iterate() as Iterable<{ text: string }>) {
  scanned++;
  if (redactSecretsDetailed(r.text).text !== r.text) changed++;
  if (/-----END [A-Z0-9 ]*PRIVATE KEY-----/.test(r.text)) endMarks++;
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(r.text)) beginMarks++;
}
console.log(JSON.stringify({ scanned, 다시_가리면_바뀌는_조각: changed, 개인키_끝표시가_남은_조각: endMarks, 개인키_시작표시가_남은_조각: beginMarks }));
