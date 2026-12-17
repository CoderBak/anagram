// HTMLFormElement resolves named controls ahead of inherited DOM members.
// A field called parentElement can even turn an ancestor walk into a cycle.
function isForm(node: Node): boolean {
  return typeof HTMLFormElement !== "undefined" && node instanceof HTMLFormElement;
}

export function domProperty<T extends Node, K extends keyof T & keyof HTMLElement>(node: T, key: K): T[K] {
  return isForm(node) ? Reflect.get(HTMLElement.prototype, key, node) as T[K] : node[key];
}

export function elementOf(node: Node): Element | null {
  return domProperty(node, "nodeType") === Node.ELEMENT_NODE ? node as Element : parentOf(node);
}

export function parentOf(node: Node): HTMLElement | null {
  return domProperty(node, "parentElement");
}

export function composedParent(el: Element): Element | null {
  const parent = domProperty(el, "parentNode");
  return typeof ShadowRoot !== "undefined" && parent instanceof ShadowRoot ? parent.host : parentOf(el);
}

export function attr(el: Element, name: string): string | null {
  return isForm(el) ? Element.prototype.getAttribute.call(el, name) : el.getAttribute(name);
}

export function hasAttr(el: Element, name: string): boolean {
  return isForm(el) ? Element.prototype.hasAttribute.call(el, name) : el.hasAttribute(name);
}

export function matches(el: Element, selector: string): boolean {
  return isForm(el) ? Element.prototype.matches.call(el, selector) : el.matches(selector);
}

export function closest(el: Element, selector: string): Element | null {
  return isForm(el) ? Element.prototype.closest.call(el, selector) : el.closest(selector);
}

export function query(el: Element, selector: string): Element | null {
  return isForm(el) ? Element.prototype.querySelector.call(el, selector) : el.querySelector(selector);
}

export function queryAll(root: ParentNode, selector: string): NodeListOf<Element> {
  return isForm(root) ? Element.prototype.querySelectorAll.call(root, selector) : root.querySelectorAll(selector);
}
