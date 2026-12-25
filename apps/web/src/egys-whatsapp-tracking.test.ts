import { describe, expect, it } from "vitest";
import {
  describeTrackingGap,
  describeUnmatchedTrackingFrame,
  normalizeSenderPhone,
  parseWhatsAppTrackingEvent,
} from "./egys-whatsapp-tracking.js";

const reference = "5713444545";

describe("parseWhatsAppTrackingEvent", () => {
  it("confirms with the documented camelCase payload", () => {
    expect(
      parseWhatsAppTrackingEvent(
        { refid: "5713444545", otp: "123456", mobilePhone: "628987654321" },
        reference,
      ),
    ).toEqual({
      type: "confirm",
      otp: "123456",
      senderPhone: "628987654321",
    });
  });

  it("accepts a numeric refid and lowercase sender field", () => {
    expect(
      parseWhatsAppTrackingEvent(
        { refid: 5713444545, otp: 4821, mobilephone: "628987654321" },
        reference,
      ),
    ).toEqual({ type: "confirm", otp: "4821", senderPhone: "628987654321" });
  });

  it("accepts a formatted plus-prefixed sender phone", () => {
    expect(
      parseWhatsAppTrackingEvent(
        { refId: reference, code: "4821", sender: "+62 898-7654-321" },
        reference,
      ),
    ).toEqual({ type: "confirm", otp: "4821", senderPhone: "+628987654321" });
  });

  it("rejects a confirmation for another attempt", () => {
    expect(
      parseWhatsAppTrackingEvent(
        { refid: "unrelated", otp: "123456", mobilePhone: "628987654321" },
        reference,
      ),
    ).toBeNull();
  });

  it("never confirms a non-numeric code for a matching reference", () => {
    expect(
      parseWhatsAppTrackingEvent(
        { refid: reference, otp: "12ab56", mobilePhone: "628987654321" },
        reference,
      ),
    ).toEqual({ type: "incomplete", otp: false, senderPhone: true });
  });

  it("reports an incomplete payload instead of confirming it", () => {
    expect(
      parseWhatsAppTrackingEvent(
        { refid: reference, otp: "123456" },
        reference,
      ),
    ).toEqual({ type: "incomplete", otp: true, senderPhone: false });
  });

  it("surfaces upstream error frames with their message", () => {
    expect(
      parseWhatsAppTrackingEvent(
        { type: "error", message: "message expired" },
        reference,
      ),
    ).toEqual({ type: "error", message: "message expired" });
  });

  it("keeps a status frame informational", () => {
    expect(
      parseWhatsAppTrackingEvent(
        { type: "info", message: "Success open socket in server" },
        reference,
      ),
    ).toEqual({ type: "info" });
  });

  it("ignores non-object payloads", () => {
    expect(parseWhatsAppTrackingEvent("ping", reference)).toBeNull();
    expect(parseWhatsAppTrackingEvent(null, reference)).toBeNull();
    expect(parseWhatsAppTrackingEvent([1, 2], reference)).toBeNull();
  });
});

describe("normalizeSenderPhone", () => {
  it.each([
    ["628987654321", "628987654321"],
    ["+628987654321", "+628987654321"],
    ["6289 8765 4321", "628987654321"],
  ])("normalises %s", (input, expected) => {
    expect(normalizeSenderPhone(input)).toBe(expected);
  });

  it.each([["abc"], [""], ["12345"], ["1234567890123456789012"], [null], [{}]])(
    "rejects %s",
    (input) => {
      expect(normalizeSenderPhone(input)).toBeNull();
    },
  );
});

describe("describeTrackingGap", () => {
  it("names the fields that blocked a matching reference", () => {
    const gap = describeTrackingGap(
      { refid: reference, otp: "123456" },
      reference,
    );
    expect(gap).toContain("reference matched");
    expect(gap).toContain("sender=missing");
    expect(gap).toContain("keys=otp,refid");
  });

  it("stays silent for events that already confirm or do not match", () => {
    expect(
      describeTrackingGap(
        { refid: reference, otp: "123456", mobilePhone: "628987654321" },
        reference,
      ),
    ).toBeNull();
    expect(describeTrackingGap({ refid: "other" }, reference)).toBeNull();
    expect(describeTrackingGap({ type: "info" }, reference)).toBeNull();
  });
});

describe("reference-less confirmations", () => {
  it("accepts a confirmation frame that names no reference", () => {
    // The socket is opened for one reference only, so a frame that carries
    // the code and the sender is already scoped to this attempt.
    expect(
      parseWhatsAppTrackingEvent(
        { otp: "123456", mobilePhone: "628987654321" },
        reference,
      ),
    ).toEqual({
      type: "confirm",
      otp: "123456",
      senderPhone: "628987654321",
    });
  });

  it("still drops a confirmation that names another reference", () => {
    expect(
      parseWhatsAppTrackingEvent(
        { refid: "999", otp: "123456", mobilePhone: "628987654321" },
        reference,
      ),
    ).toBeNull();
  });
});

describe("describeUnmatchedTrackingFrame", () => {
  it("names the keys and masks long digit runs", () => {
    const text = describeUnmatchedTrackingFrame(
      { type: "qr", code: "123456789", nested: { phone: 628987654321 } },
      reference,
    );
    expect(text).toContain("keys=code,nested,type");
    expect(text).toContain("…");
    expect(text).not.toContain("123456789");
  });

  it("ignores non-object frames", () => {
    expect(describeUnmatchedTrackingFrame("hello", reference)).toBeNull();
    expect(describeUnmatchedTrackingFrame([1, 2], reference)).toBeNull();
  });
});

describe("wrapped relay payloads", () => {
  it("confirms from a frame that nests the payload under data", () => {
    expect(
      parseWhatsAppTrackingEvent(
        {
          type: "message",
          data: { refid: reference, otp: "4821", sender: "628987654321" },
        },
        reference,
      ),
    ).toEqual({ type: "confirm", otp: "4821", senderPhone: "628987654321" });
  });

  it("names nested keys when the payload still cannot confirm", () => {
    const text = describeUnmatchedTrackingFrame(
      { type: "message", data: { foo: 1 } },
      reference,
    );
    expect(text).toContain("data.foo");
  });
});

describe("relay field aliases", () => {
  it("confirms from a senderNumber + verificationCode frame", () => {
    expect(
      parseWhatsAppTrackingEvent(
        {
          ref_id: reference,
          verificationCode: "4821",
          senderNumber: "+62 812-3456-7890",
        },
        reference,
      ),
    ).toEqual({ type: "confirm", otp: "4821", senderPhone: "+6281234567890" });
  });
});

describe("WhatsApp JID normalization, stringified envelopes, and scoped errors", () => {
  it.each([
    ["628123456789@s.whatsapp.net", "628123456789"],
    ["628123456789:12@s.whatsapp.net", "628123456789"],
    ["+628123456789:4@c.us", "+628123456789"],
  ])("strips JID and device suffix from %s", (input, expected) => {
    expect(normalizeSenderPhone(input)).toBe(expected);
  });

  it("parses stringified JSON inside an envelope field", () => {
    expect(
      parseWhatsAppTrackingEvent(
        {
          type: "message",
          data: JSON.stringify({
            refid: reference,
            otp: "7788",
            from: "628123456789:3@s.whatsapp.net",
          }),
        },
        reference,
      ),
    ).toEqual({ type: "confirm", otp: "7788", senderPhone: "628123456789" });
    expect(
      describeUnmatchedTrackingFrame(
        { type: "message", data: JSON.stringify({ foo: 1 }) },
        reference,
      ),
    ).toContain("data.foo");
  });

  it("ignores error frames naming another reference while surfacing matching or unscoped errors", () => {
    expect(
      parseWhatsAppTrackingEvent(
        { type: "error", refid: "other-ref", message: "expired" },
        reference,
      ),
    ).toBeNull();
    expect(
      parseWhatsAppTrackingEvent(
        { type: "error", refid: reference, message: "expired" },
        reference,
      ),
    ).toEqual({ type: "error", message: "expired" });
    expect(
      parseWhatsAppTrackingEvent(
        { type: "error", message: "socket failed" },
        reference,
      ),
    ).toEqual({ type: "error", message: "socket failed" });
  });
});
