import { describe, expect, it } from "vitest";
import { classifyMessage, replyText, roomMentionedIn } from "../src/messages/classify.js";

describe("guest message classification", () => {
  it("classifies normal questions without escalation", () => {
    const result = classifyMessage("What time is breakfast?");
    expect(result.topics).toContain("question");
    expect(result.escalate).toBe(false);
  });

  it("classifies noise, lost property, late arrival and early check-in", () => {
    expect(classifyMessage("The neighbours are too loud").topics).toContain("noise");
    expect(classifyMessage("I lost my wallet").topics).toContain("lost_property");
    expect(classifyMessage("We are arriving late tonight").topics).toContain("late_arrival");
    expect(classifyMessage("Can we check in early?").topics).toContain("early_checkin");
  });

  it("classifies room problems and safety concerns", () => {
    const broken = classifyMessage("The shower is broken and not working");
    expect(broken.topics).toContain("room_problem");
    expect(broken.broken).toBe(true);
    expect(broken.escalate).toBe(false);

    const safety = classifyMessage("There is smoke and someone could get hurt");
    expect(safety.topics).toContain("safety");
    expect(safety.escalate).toBe(true);
  });

  it("escalates refunds and never promises money in the reply text", () => {
    const refund = classifyMessage("I want a refund and my money back");
    expect(refund.topics).toContain("refund");
    expect(refund.escalate).toBe(true);
    const text = replyText(refund, false);
    expect(text.toLowerCase()).toContain("manager");
    expect(text.toLowerCase()).not.toMatch(/we (will|can) refund|approved a refund|i (will|can) refund/);
    expect(text.toLowerCase()).toMatch(/can('|’)t approve|cannot approve|never promise|escalated/);
  });

  it("does not treat ordinary amenity questions as room problems or safety issues", () => {
    expect(classifyMessage("Is there wifi?").broken).toBe(false);
    expect(classifyMessage("Where is the shower?").broken).toBe(false);
    expect(classifyMessage("Can I book a day trip?").safety).toBe(false);
  });

  it("extracts mentioned room numbers", () => {
    expect(roomMentionedIn("Please fix room 304")).toBe(304);
    expect(roomMentionedIn("hello")).toBeUndefined();
  });
});
