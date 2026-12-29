import { describe, expect, it } from "vitest";
import { findVerificationCode } from "../verificationCode";

const code = (subject: string, body = "") => findVerificationCode(subject, body)?.code ?? null;

describe("findVerificationCode", () => {
  it("finds a code before the words (Google)", () => {
    expect(code("G-123456 is your Google verification code")).toBe("G-123456");
  });

  it("finds a split code after the words, and copies it without the space", () => {
    const found = findVerificationCode("Sign in to Acme", "Hi Ann,\n\nYour verification code is 482 913. It expires in 10 minutes.");
    expect(found).toEqual({ code: "482913", shown: "482 913" });
  });

  it("finds a code on the line after the words", () => {
    expect(code("Your login code", "Use this code to log in:\n\n   739204\n\nIf you didn't ask for it, ignore this email.")).toBe("739204");
  });

  it("finds a code in the subject alone", () => {
    expect(code("Your Slack confirmation code: 482-107", "")).toBe("482107");
  });

  it("finds a code of capitals and digits", () => {
    expect(code("Confirm your email", "Enter this one-time code: 7KQ2ZX")).toBe("7KQ2ZX");
  });

  it("finds codes in other languages", () => {
    expect(code("Mã xác minh của bạn", "Mã xác minh của bạn là 581 204")).toBe("581204");
    expect(code("Tu código", "Tu código de verificación es 903117")).toBe("903117");
  });

  it("prefers the code to other numbers in the message", () => {
    const body = "Order #48213 shipped. Call 415 555 1234.\nYour security code is 662019.\n© 2026 Acme";
    expect(code("Security alert", body)).toBe("662019");
  });

  it("leaves ordinary mail alone", () => {
    expect(code("Your order #12345 has shipped", "Total $1234. Questions? Call +1 415 555 1234.")).toBeNull();
    expect(code("Weekly digest", "Here's what happened in 2026. Read 8 new posts from your team.")).toBeNull();
    expect(code("Moving?", "Update your zip code 94110 in your profile to keep deliveries on time.")).toBeNull();
    expect(code("Holiday sale", "Use promo code SAVE20 at checkout for 20% off.")).toBeNull();
    expect(code("Newsletter", "Use code SAVE20 at checkout. © 2026 Shop")).toBeNull();
  });

  it("ignores a code in the quoted message a reply quotes", () => {
    const body = "Thanks, got in fine!\n\nOn Mon, Jan 5, 2026, Acme wrote:\n> Your verification code is 482913";
    expect(code("Re: Your verification code", body)).toBeNull();
    expect(code("Re: hi", "Thanks!\n> Your verification code is 482913")).toBeNull();
  });

  it("doesn't take a year, a phone number or a price for a code", () => {
    expect(code("Verify your account", "Verify your account before Dec 31, 2026 by clicking the link below.")).toBeNull();
    expect(code("Verify your phone", "We'll call your phone number 415 555 1234 to verify it.")).toBeNull();
  });
});
