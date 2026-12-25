import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  addressOf,
  billAmount,
  billCandidate,
  billFeedConfig,
  billReference,
  BILL_FEED_RULES,
  isBillLike,
  shouldSend,
  plainText,
  providerGuess,
} from "../bill-feed";
import { BillFeedService } from "../bill-feed.service";

vi.mock("../storage/content-crypto", () => ({ openRows: async (_t: string, rows: unknown[]) => rows }));

beforeAll(() => {
  process.env.MISSIVE_DATA_KEY ??= "test-key-0123456789abcdef0123456789abcdef";
});

describe("which mail is a bill", () => {
  it("takes invoice-labelled mail, bill words (English and Vietnamese) and billing mailboxes", () => {
    expect(isBillLike({ classification: "invoice", subject: "Hello" })).toBe(true);
    expect(isBillLike({ subject: "[GitHub] Payment receipt for theaiinc" })).toBe(true);
    expect(isBillLike({ subject: "Your Cloudflare invoice is available" })).toBe(true);
    expect(isBillLike({ subject: "Thông báo hóa đơn tiền điện tháng 11" })).toBe(true);
    expect(isBillLike({ subject: "Hoa don dien tu so 00002051" })).toBe(true);
    expect(isBillLike({ subject: "We could not charge your card" })).toBe(true);
    // The accountant's e-invoices say only "HĐĐT" and come from hoadon_…@.
    expect(isBillLike({ subject: "CÔNG TY TNHH TƯ VẤN - THƯƠNG MẠI KHÁNH LINH GỬI HĐĐT (Ngày 09/07/2026, số 00024219)" })).toBe(true);
    expect(isBillLike({ subject: "Thông tin đơn hàng", senderAddress: "hoadon_khanhlinh@win-tech.vn" })).toBe(true);
    expect(isBillLike({ subject: "[TIKTAK COWORKING SPACE ĐÀ NẴNG] THÔNG BÁO THANH TOÁN TIỀN THUÊ DỊCH VỤ - THE AI" })).toBe(true);
    expect(isBillLike({ subject: "Monthly statement", senderAddress: "x@y.z" })).toBe(true);
    expect(isBillLike({ subject: "Your November summary", senderAddress: "Google Payments <payments-noreply@google.com>" })).toBe(true);
    expect(isBillLike({ subject: "Lunch on Friday?", senderAddress: "an@example.com" })).toBe(false);
    expect(isBillLike({ subject: "[theaiinc/bookeeper] PR #63 merged", senderAddress: "notifications@github.com" })).toBe(false);
    // Repository notifications mention payments in code, not bills.
    expect(isBillLike({ subject: "Re: [valefront/site] Payment page names the company's bank", senderAddress: "notifications@github.com" })).toBe(false);
    expect(isBillLike({ subject: "[theaiinc/bookeeper] Invoice export (#12)" })).toBe(false);
    // Argus's own billing alerts would loop back as new bills.
    expect(isBillLike({ subject: "[Argus] Billing · GitHub: overdue (Aegis)", classification: "invoice" })).toBe(false);
    // "billing" inside a word is not the word.
    expect(isBillLike({ subject: "Rebillingual newsletter" })).toBe(false);
  });

  it("guesses the provider from the sender only when it knows it", () => {
    expect(providerGuess("GitHub <noreply@github.com>", "x")).toBe("github");
    expect(providerGuess("billing@notify.cloudflare.com", "x")).toBe("cloudflare");
    expect(providerGuess("payments-noreply@google.com", "Google Cloud Platform & APIs: payment received")).toBe("google-cloud");
    expect(providerGuess("payments-noreply@google.com", "Your Google Workspace invoice")).toBe("google-workspace");
    expect(providerGuess("payments-noreply@google.com", "Something else")).toBeUndefined();
    expect(providerGuess("x@evilgithub.com", "x")).toBeUndefined();
    expect(providerGuess("sales_dn@lotushospitality.vn", "x")).toBe("office");
    expect(providerGuess("hoadon_khanhlinh@win-tech.vn", "x")).toBe("accounting");
    expect(addressOf("Neon <billing@neon.tech>")).toBe("billing@neon.tech");
  });
});

describe("what is read from a bill", () => {
  it("reads the total, or the only amount, and leaves anything ambiguous out", () => {
    expect(billAmount("Subtotal $190.00\nTax $10.93\nTotal: $200.93")).toEqual({ currency: "USD", amount: "200.93" });
    expect(billAmount("Amount due USD 1,234.50")).toEqual({ currency: "USD", amount: "1234.50" });
    expect(billAmount("Tổng cộng: 8.516.857 ₫")).toEqual({ currency: "VND", amount: "8516857" });
    expect(billAmount("Số tiền thanh toán 13,200,000 VND")).toEqual({ currency: "VND", amount: "13200000" });
    expect(billAmount("You were charged $38.40 for Neon.")).toEqual({ currency: "USD", amount: "38.40" });
    // Two different totals, or several amounts and no total: not guessed.
    expect(billAmount("Total $5.00\nTotal $7.00")).toBeUndefined();
    expect(billAmount("Plan $5.00, usage $2.00")).toBeUndefined();
    expect(billAmount("No money here")).toBeUndefined();
  });

  it("reads an invoice or receipt number that holds a digit", () => {
    expect(billReference("Invoice number: IN-90429190")).toBe("IN-90429190");
    expect(billReference("Receipt #2785-3996-7944")).toBe("2785-3996-7944");
    expect(billReference("Your invoice HQCGVG-00003 is ready")).toBe("HQCGVG-00003");
    expect(billReference("Hóa đơn số 00002051")).toBe("00002051");
    expect(billReference("Your invoice is ready")).toBeUndefined();
    // "bill" inside "billing", or a path in a link, is not an invoice number.
    expect(billReference("Open https://console.cloud.google.com/billing/01EE89-25903E-E24F48/settings")).toBeUndefined();
    expect(billReference("Order ORD-1A2132C1C038089APayment received")).toBe("ORD-1A2132C1C038089A");
  });

  it("builds the candidate from subject and body, never sending the body", () => {
    const c = billCandidate({
      id: "m1",
      subject: "Your receipt from Anthropic #2785-3996-7944",
      senderName: "Anthropic",
      senderAddress: "invoice+statements@mail.anthropic.com",
      receivedAt: "2026-11-20T03:00:00Z",
      body: "<p>Amount paid</p><p>$111.11</p><table><tr><td>Total</td><td>$111.11</td></tr></table>",
    });
    expect(c).toEqual({
      messageId: "missive:m1",
      sender: "Anthropic <invoice+statements@mail.anthropic.com>",
      subject: "Your receipt from Anthropic #2785-3996-7944",
      receivedAt: "2026-11-20T03:00:00.000Z",
      providerId: "anthropic",
      amount: "111.11",
      currency: "USD",
      reference: "2785-3996-7944",
    });
    expect(plainText("<style>x{}</style>a<br>b&nbsp;c").trim()).toBe("a\nb c");
  });

  it("is off unless every setting is there", () => {
    const env = {
      BILL_FEED_ACCOUNTS: "Steve.Tran@theaiinc.com, ",
      BOOKKEEPER_URL: "https://bookkeeper.theaiinc.com/",
      BOOKKEEPER_BILLS_CLIENT_ID: "missive-bookkeeper-bills",
      BOOKKEEPER_BILLS_CLIENT_SECRET: "s",
    };
    expect(billFeedConfig(env)).toMatchObject({
      accounts: new Set(["steve.tran@theaiinc.com"]),
      bookkeeperUrl: "https://bookkeeper.theaiinc.com",
      issuer: "https://id.theaiinc.com",
      sinceDays: 14,
    });
    expect(billFeedConfig({ ...env, BOOKKEEPER_BILLS_CLIENT_SECRET: "" })).toBeNull();
    expect(billFeedConfig({ ...env, BOOKKEEPER_URL: "http://bk" })).toBeNull();
    expect(billFeedConfig({ ...env, BILL_FEED_ACCOUNTS: "" })).toBeNull();
  });
});

describe("which mailboxes", () => {
  const config = { accounts: new Set(["steve.tran@theaiinc.com"]), providerAccounts: new Set(["stevetran.dev@gmail.com"]) };
  it("sends bill-like mail of the work mailbox, and only providers' bills from the personal one", () => {
    expect(shouldSend(config, { accountEmail: "Steve.Tran@theaiinc.com", subject: "Your receipt", senderAddress: "shop@example.com" })).toBe(true);
    // The personal mailbox: Cloudflare, Neon and Anthropic bill it…
    expect(shouldSend(config, { accountEmail: "stevetran.dev@gmail.com", subject: "[Action required] Payment failed for invoice #IN-96144073", senderAddress: "noreply@notify.cloudflare.com" })).toBe(true);
    expect(shouldSend(config, { accountEmail: "stevetran.dev@gmail.com", subject: "A failed $111.11 payment to Anthropic, PBC was unsuccessful", senderAddress: "failed-payments@mail.anthropic.com" })).toBe(true);
    expect(shouldSend(config, { accountEmail: "stevetran.dev@gmail.com", subject: "Payment received for Neon, LLC invoice (#HQCGVG-00003)", senderAddress: "noreply@ar.neon.tech" })).toBe(true);
    // …but rides, flights and shopping there are personal.
    expect(shouldSend(config, { accountEmail: "stevetran.dev@gmail.com", subject: "Your Grab E-Receipt", senderAddress: "no-reply@grab.com" })).toBe(false);
    expect(shouldSend(config, { accountEmail: "stevetran.dev@gmail.com", subject: "Payment Successful for Flight Booking", senderAddress: "booking@traveloka.com" })).toBe(false);
    // A provider's newsletter is still not a bill.
    expect(shouldSend(config, { accountEmail: "stevetran.dev@gmail.com", subject: "What's new in Neon", senderAddress: "changelog@neon.tech" })).toBe(false);
    // Another mailbox: nothing.
    expect(shouldSend(config, { accountEmail: "info@valefront.com", subject: "Invoice INV-1", senderAddress: "billing@cloudflare.com" })).toBe(false);
  });

  it("works with only the provider list", () => {
    expect(billFeedConfig({ BILL_FEED_PROVIDER_ACCOUNTS: "stevetran.dev@gmail.com", BOOKKEEPER_URL: "https://bk", BOOKKEEPER_BILLS_CLIENT_ID: "c", BOOKKEEPER_BILLS_CLIENT_SECRET: "s" })?.providerAccounts).toEqual(new Set(["stevetran.dev@gmail.com"]));
  });
});

describe("BillFeedService", () => {
  const config = billFeedConfig({
    BILL_FEED_ACCOUNTS: "steve@theaiinc.com",
    BOOKKEEPER_URL: "https://bk.test",
    BOOKKEEPER_BILLS_CLIENT_ID: "missive-bookkeeper-bills",
    BOOKKEEPER_BILLS_CLIENT_SECRET: "secret",
    AEGIS_ISSUER: "https://id.test",
  })!;
  const mail = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    subject: "Your invoice INV-1",
    body: "Total $200.93",
    sender_name: "GitHub",
    sender_address: "noreply@github.com",
    account_email: "Steve@theaiinc.com",
    classification: null,
    received_at: new Date("2026-12-01T08:00:00Z"),
    owner_id: "u1",
    feed_status: null,
    attempts: 0,
    ...over,
  });

  function setup(rows: unknown[], bookkeeper: (n: number) => Response) {
    const marks: unknown[][] = [];
    const pg = {
      query: vi.fn(async (sql: string, params: unknown[]) => {
        if (sql.includes("FROM missives")) {
          // Mail skipped under older rules is looked at again.
          expect(sql).toContain("b.rules < $3");
          expect(params[2]).toBe(BILL_FEED_RULES);
          return { rows };
        }
        marks.push(params);
        return { rows: [] };
      }),
    };
    let posts = 0;
    const bodies: unknown[] = [];
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      if (url === "https://id.test/token") {
        const form = new URLSearchParams(String(init.body));
        expect(form.get("grant_type")).toBe("client_credentials");
        expect(form.get("resource")).toBe("https://bk.test");
        expect(form.get("scope")).toBe("bookeeper:write");
        return Response.json({ access_token: "tok", expires_in: 300 });
      }
      expect(url).toBe("https://bk.test/v1/bill-candidates");
      expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok");
      bodies.push(JSON.parse(String(init.body)));
      return bookkeeper(++posts);
    }) as unknown as typeof fetch;
    const service = new BillFeedService(pg as never);
    return { service, marks, fetcher, bodies, pg };
  }

  it("sends bill-like mail of the configured accounts once, and marks the rest as looked at", async () => {
    const { service, marks, fetcher, bodies } = setup(
      [
        mail("bill"),
        mail("other-account", { account_email: "someone@theaiinc.com" }),
        mail("not-a-bill", { subject: "Lunch?", body: "$5" }),
      ],
      () => new Response("{}", { status: 201 })
    );
    expect(await service.run(config, fetcher)).toEqual({ sent: 1, skipped: 2, failed: 0 });
    expect(bodies).toEqual([
      {
        messageId: "missive:bill",
        sender: "GitHub <noreply@github.com>",
        subject: "Your invoice INV-1",
        receivedAt: "2026-12-01T08:00:00.000Z",
        providerId: "github",
        amount: "200.93",
        currency: "USD",
        reference: "INV-1",
      },
    ]);
    expect(marks.map((m) => [m[0], m[1]])).toEqual([
      ["bill", "sent"],
      ["other-account", "skipped"],
      ["not-a-bill", "skipped"],
    ]);
  });

  it("keeps a refused bill pending, and gives up after 10 tries", async () => {
    const { service, marks, fetcher } = setup(
      [mail("a"), mail("b", { feed_status: "pending", attempts: 9 })],
      () => new Response("no", { status: 503 })
    );
    expect(await service.run(config, fetcher)).toEqual({ sent: 0, skipped: 0, failed: 2 });
    expect(marks.map((m) => [m[0], m[1], m[2]])).toEqual([
      ["a", "pending", 1],
      ["b", "failed", 10],
    ]);
    expect(String(marks[0]![3])).toContain("503");
  });

  it("does nothing when not configured", async () => {
    const { service, pg, fetcher } = setup([mail("a")], () => new Response("{}", { status: 201 }));
    expect(await service.run(null, fetcher)).toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect(pg.query).not.toHaveBeenCalled();
  });
});
