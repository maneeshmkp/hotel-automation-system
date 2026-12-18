export function classifyMessage(text) {
  const message = String(text || "").toLowerCase();
  const topics = [];
  const safety = /\b(safety|unsafe|danger(?:ous)?|hazard|hurt\w*|injur\w*|fire|smoke|gas|carbon monoxide|electric(?:al)? shock|spark(?:s|ing)?|exposed wire|unsafe wiring|broken glass|slippery|blocked (?:fire )?exit|emergency|ambulance|police|attack|blood)\b/.test(message) ||
    /\b(?:could|might|may|can)\s+(?:get\s+)?(?:hurt\w*|injur\w*|burn\w*)\b/.test(message) ||
    /\b(fell|fallen|slipped|slipping|tripped|tripping|burned|burnt)\b/.test(message) ||
    /\bmedical emergency\b/.test(message);
  const refund = /\b(refund|money back|return my money|reimburse|compensation|charge back)\b/.test(message) ||
    /\bcharge me (?:for |a )?refund\b/.test(message);
  const broken = /\b(broken|not working|not functioning|doesn't work|does not work|won't work|will not work|won'?t turn on|leak(?:ing)?|flood|water everywhere|no hot water|no heat|no air conditioning|faulty|damaged|blocked drain|drain(?:age)? blocked|clogged|toilet(?: is)? blocked|toilet(?: is)? clogged|won't flush|will not flush|won't lock|will not lock|no electricity|power outage|aircon(?: is)? (?:broken|out)|sparking|flickering|no funciona)\b/.test(message) ||
    /\b(?:tv|wifi|shower|heating|air conditioning|aircon|ac)\b.{0,40}\b(broken|not working|doesn't work|won't|will not|out|faulty|damaged)\b/.test(message) ||
    /\b(broken|not working|doesn't work|won't|faulty|damaged).{0,40}\b(?:tv|wifi|shower|heating|air conditioning|aircon|ac)\b/.test(message);

  if (broken) topics.push("room_problem");
  if (/\b(noise|noisy|loud|music|construction|party|banging|slamming|neighbou?rs?|next door)\b/.test(message)) topics.push("noise");
  if (/\b(late arrival|arriv(?:e|ing) late|late check.?in|checking in late)\b/.test(message)) topics.push("late_arrival");
  if (/\b(early check.?in|check in early|check-in early|arrive early)\b/.test(message)) topics.push("early_checkin");
  if (refund) topics.push("refund");
  if (/\b(lost|left behind|forgot|misplaced|missing (?:item|bag|luggage|phone|wallet|property))\b/.test(message)) topics.push("lost_property");
  if (safety) topics.push("safety");
  if (
    topics.length === 0 ||
    message.includes("?") ||
    /\b(what|where|when|how|can i|can you|could you|would you|is it|is there|are there|do you|does it)\b/.test(message)
  ) topics.push("question");

  return {
    topics: [...new Set(topics)],
    safety,
    refund,
    broken,
    escalate: safety || refund
  };
}

export function replyText(classification, hasRepairRoom) {
  const parts = [];
  if (classification.safety) {
    parts.push("Thank you for telling us. Please move away from the affected area if you can do so safely. I have escalated this for immediate attention.");
  }
  if (classification.refund) {
    parts.push("I can’t approve or promise a refund, but I have escalated your request to the manager for review.");
  }
  if (classification.broken) {
    parts.push(hasRepairRoom
      ? "I’m sorry about the problem. We’re arranging for our repair team to look into it."
      : "I’m sorry about the problem. Could you tell us which room and item is affected so we can help?");
  }
  if (classification.topics.includes("noise")) {
    parts.push("I’m sorry the noise is disturbing you. We’ll look into it and do what we can to make your stay more comfortable.");
  }
  if (classification.topics.includes("lost_property")) {
    parts.push("I’m sorry you’re missing your item. We’ll check with the team and get back to you if it is found.");
  }
  if (classification.topics.includes("late_arrival")) {
    parts.push("Thank you for letting us know about your late arrival. We’ve noted your message.");
  }
  if (classification.topics.includes("early_checkin")) {
    parts.push("Thank you for asking. Early check-in depends on room availability, so we’ll confirm when we can.");
  }
  if (parts.length === 0 || classification.topics.includes("question")) {
    parts.push("Thank you for your message. We’ve received it and will help as soon as we can.");
  }
  return parts.join(" ");
}

export function roomMentionedIn(text) {
  const match = String(text || "").match(/\broom\s*(?:number|no\.?|#)?\s*([1-4]0[1-5])\b/i);
  return match ? Number(match[1]) : undefined;
}
