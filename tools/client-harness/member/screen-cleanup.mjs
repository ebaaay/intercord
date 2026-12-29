const controls = ".ic-channel, .ic-members, .ic-message, .ic-composer, [contenteditable=true], textarea, [role=textbox]";

export function memberPageState(page, {absent, permitted = [], extra = [], controlLabels}) {
  return page.locator("body").evaluate((body, {absent, permitted, selector, controlLabels}) => {
    const contents = [body.ownerDocument.documentElement.outerHTML, body.textContent,
      ...Array.from(body.querySelectorAll("input, textarea"), input => input.value)].join("\n");
    const named = controlLabels ? new RegExp(controlLabels, "i") : null;
    const nodes = new Set(body.querySelectorAll(selector));
    if (named) for (const node of body.querySelectorAll("button, [role=button], [role=menuitem], input[type=submit]")) {
      if ([node.textContent, node.getAttribute("aria-label"), node.getAttribute("title"), node.getAttribute("value")]
        .some(label => label && named.test(label.trim()))) nodes.add(node);
    }
    return {
      hasData: absent.some(value => value && contents.includes(value)),
      controls: Array.from(nodes).filter(node => !permitted.some(rule => node.matches(rule))).length
    };
  }, {absent, permitted, controlLabels, selector: [controls, ...extra].join(", ")});
}
