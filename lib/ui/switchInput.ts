/** The native, labelled switch used in Settings and setup. */
export function switchInput(id: string): HTMLInputElement {
  const input = document.createElement("input");
  input.id = id;
  input.className = "input";
  input.type = "checkbox";
  input.setAttribute("switch", "");
  input.setAttribute("role", "switch");
  return input;
}
