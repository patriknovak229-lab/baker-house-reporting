import { describe, it, expect, vi, afterEach } from "vitest";
import { normaliseIco, parseAresSubject, lookupCompanyByIco } from "./aresLookup";
import { enrichFieldsFromAres, type ExtractedInvoiceFields } from "./invoiceFieldExtractor";
import { missingInvoiceFields, invoiceFieldsToAskFor } from "./invoiceUtils";

/** ARES's real response shape, trimmed, with placeholder values — this repo
 *  is public, so no customer's identity belongs in a fixture. */
const SUBJECT = {
  ico: "12345678",
  obchodniJmeno: "Ukázka s.r.o.",
  dic: "CZ12345678",
  datumVzniku: "2022-04-05",
  sidlo: {
    kodStatu: "CZ",
    nazevObce: "Brno",
    textovaAdresa: "Náměstí Svobody 1, 602 00 Brno",
  },
};

afterEach(() => vi.unstubAllGlobals());

const stubFetch = (body: unknown, ok = true) =>
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok, json: async () => body })));

describe("normaliseIco", () => {
  it("keeps leading zeros that a number would lose", () => {
    expect(normaliseIco("01234567")).toBe("01234567");
    expect(normaliseIco("1234567")).toBe("01234567");
  });

  it("strips formatting", () => {
    expect(normaliseIco(" 123 456 78 ")).toBe("12345678");
  });

  it("rejects anything that is not an IČO", () => {
    expect(normaliseIco("CZ12345678")).toBe("12345678"); // digits survive
    expect(normaliseIco("PL5251985295")).toBeNull();     // too long — foreign VAT
    expect(normaliseIco("")).toBeNull();
    expect(normaliseIco(null)).toBeNull();
  });
});

describe("parseAresSubject", () => {
  it("pulls the registered identity out", () => {
    expect(parseAresSubject(SUBJECT)).toEqual({
      companyName: "Ukázka s.r.o.",
      companyAddress: "Náměstí Svobody 1, 602 00 Brno",
      dic: "CZ12345678",
      dissolvedOn: null,
    });
  });

  it("reports a dissolved company rather than hiding it", () => {
    expect(parseAresSubject({ ...SUBJECT, datumZaniku: "2025-01-31" })?.dissolvedOn)
      .toBe("2025-01-31");
  });

  it("tolerates a record with no VAT registration or address", () => {
    expect(parseAresSubject({ obchodniJmeno: "Jan Podnikatel", ico: "1" })).toEqual({
      companyName: "Jan Podnikatel",
      companyAddress: null,
      dic: null,
      dissolvedOn: null,
    });
  });

  it("returns null when there is no name — that is what we came for", () => {
    expect(parseAresSubject({ ico: "12345678" })).toBeNull();
    expect(parseAresSubject(null)).toBeNull();
  });
});

describe("lookupCompanyByIco", () => {
  it("resolves an IČO", async () => {
    stubFetch(SUBJECT);
    expect((await lookupCompanyByIco("12345678"))?.companyName).toBe("Ukázka s.r.o.");
  });

  it("returns null on an unknown IČO without throwing", async () => {
    stubFetch({}, false);
    expect(await lookupCompanyByIco("99999999")).toBeNull();
  });

  it("returns null when the register is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("ETIMEDOUT"); }));
    expect(await lookupCompanyByIco("12345678")).toBeNull();
  });

  it("never calls out for a foreign VAT number", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    expect(await lookupCompanyByIco("PL5251985295")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

const fields = (over: Partial<ExtractedInvoiceFields> = {}): ExtractedInvoiceFields => ({
  companyName: null, companyAddress: null, ico: null, dic: null, email: null,
  hasOtherRequests: false, ...over,
});

describe("enrichFieldsFromAres", () => {
  it("completes a request holding an IČO and an email but no name", async () => {
    stubFetch(SUBJECT);
    const before = fields({ ico: "12345678", dic: "CZ12345678", email: "ucetni@ukazka.cz" });
    expect(missingInvoiceFields(before)).toEqual(["companyName"]);

    const after = await enrichFieldsFromAres(before);
    expect(after.companyName).toBe("Ukázka s.r.o.");
    expect(missingInvoiceFields(after)).toEqual([]);
  });

  it("prefers the registered name over what the guest typed", async () => {
    stubFetch(SUBJECT);
    const after = await enrichFieldsFromAres(fields({ ico: "12345678", companyName: "Ukazka" }));
    expect(after.companyName).toBe("Ukázka s.r.o.");
  });

  it("leaves a foreign customer's details alone", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const before = fields({ dic: "PL5251985295", companyName: "Acme sp. z o.o.", email: "a@b.pl" });
    expect(await enrichFieldsFromAres(before)).toEqual(before);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps what the guest gave when the register is down", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("ETIMEDOUT"); }));
    const before = fields({ ico: "12345678", companyName: "Ukazka", email: "a@b.cz" });
    expect(await enrichFieldsFromAres(before)).toEqual(before);
  });
});

describe("invoiceFieldsToAskFor", () => {
  it("does not ask for the name while the ID is also missing", () => {
    expect(invoiceFieldsToAskFor(["companyName", "companyId", "email"]))
      .toEqual(["companyId", "email"]);
  });

  it("does ask for the name once an ID is in hand but ARES could not resolve it", () => {
    expect(invoiceFieldsToAskFor(["companyName", "email"]))
      .toEqual(["companyName", "email"]);
    expect(invoiceFieldsToAskFor(["companyName"])).toEqual(["companyName"]);
  });

  it("passes everything else through", () => {
    expect(invoiceFieldsToAskFor(["email"])).toEqual(["email"]);
    expect(invoiceFieldsToAskFor([])).toEqual([]);
  });
});
