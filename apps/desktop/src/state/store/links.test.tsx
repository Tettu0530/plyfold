// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";

import { useLinks, useProfilesToAsk } from "./links";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

it("does not re-render useProfilesToAsk consumers when unrelated link fields change", () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let renders = 0;

  function Consumer() {
    renders++;
    useProfilesToAsk("s1");
    return null;
  }

  try {
    act(() => root.render(<Consumer />));
    const initial = renders;
    for (let i = 0; i < 5; i++) {
      act(() => {
        useLinks.setState({ waiting: [{ id: `d${i}`, name: `Phone ${i}`, computer: false, created_at: i }] });
      });
    }
    expect(renders).toBe(initial);
  } finally {
    act(() => root.unmount());
    container.remove();
    useLinks.setState({ waiting: [] });
  }
});
