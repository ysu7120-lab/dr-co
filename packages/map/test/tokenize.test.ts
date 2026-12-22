import { describe, expect, it } from "vitest";
import { queryTerms, tokenize } from "../src/index.js";

describe("토큰 만들기", () => {
  it("한글은 두 글자씩 겹쳐 쪼갠다", () => {
    expect(tokenize("출시일은")).toEqual(["출시", "시일", "일은"]);
  });
  it("한 글자 낱말은 그대로 둔다", () => {
    expect(tokenize("일")).toEqual(["일"]);
  });
  it("영문은 소문자 낱말이고 기호로 이어진 것은 붙인 형태도 낸다", () => {
    expect(tokenize("A-100")).toEqual(["a", "100", "a100"]);
    expect(tokenize("unit_price")).toEqual(["unit", "price", "unitprice"]);
    expect(tokenize("2026-12-29")).toEqual(["2026", "12", "29", "20261229"]);
  });
  it("전각·호환 글자를 정규화한다", () => {
    expect(tokenize("ＡＰＩ")).toEqual(["api"]);
  });
  it("조사가 붙어도 같은 조각이 겹친다", () => {
    const doc = new Set(tokenize("환불을 구현했다"));
    expect(queryTerms("환불 구현").every((t) => doc.has(t))).toBe(true);
  });
});

describe("질문에서 검색어 뽑기", () => {
  it("의문어와 조사를 걷어 낸다", () => {
    const t = queryTerms("환불 API 출시일은 언제지?");
    expect(t).toContain("환불");
    expect(t).toContain("api");
    expect(t).toContain("출시");
    expect(t).not.toContain("언제");
  });
  it("의문어만 있으면 검색어가 없다", () => {
    expect(queryTerms("뭐야?")).toEqual([]);
  });
  it("중복을 없앤다", () => {
    const t = queryTerms("환불 환불 환불");
    expect(t.filter((x) => x === "환불")).toHaveLength(1);
  });
});
