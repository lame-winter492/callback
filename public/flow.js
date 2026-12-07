// Every platform works in two steps: set the rules, then review what matched and delete.
export function createFlow({ $, rules, review, back, summary }) {
  const show = (mode, text) => {
    $(rules).hidden = mode !== 'rules';
    $(review).hidden = mode !== 'review';
    if (text !== undefined) $(summary).textContent = text;
    // Start each step at the top.
    ($(mode === 'rules' ? rules : review).closest('.scroll, main') ?? document.documentElement).scrollTo?.({ top: 0 });
  };
  $(back).addEventListener('click', () => show('rules'));
  return { show };
}

/** "Older than 1 year · contains "crypto"": the rules in one line, so you remember what you asked for. */
export function ruleSummary({ days, keywords = [], keep = [], extra = [] }) {
  const parts = [];
  if (days !== '' && days != null) parts.push(`older than ${days} day${days === 1 ? '' : 's'}`);
  if (keywords.length) parts.push(`contains ${keywords.map((k) => `"${k}"`).join(' or ')}`);
  if (keep.length) parts.push(`keeping ${keep.map((k) => `"${k}"`).join(', ')}`);
  parts.push(...extra.filter(Boolean));
  return parts.length ? parts.join(' · ') : 'no limits';
}
