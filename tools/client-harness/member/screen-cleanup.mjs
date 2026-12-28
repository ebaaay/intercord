const controls = ".ic-channel, .ic-members, .ic-message, .ic-composer, [contenteditable=true], textarea, [role=textbox]";

export function memberPageState(page, {absent, permitted = [], extra = []}) {
  return page.locator("body").evaluate((body, {absent, permitted, selector}) => {
    const contents = [body.ownerDocument.documentElement.outerHTML, body.textContent,
      ...Array.from(body.querySelectorAll("input, textarea"), input => input.value)].join("\n");
    return {
      hasData: absent.some(value => value && contents.includes(value)),
      controls: Array.from(body.querySelectorAll(selector)).filter(node => !permitted.some(rule => node.matches(rule))).length
    };
  }, {absent, permitted, selector: [controls, ...extra].join(", ")});
}
