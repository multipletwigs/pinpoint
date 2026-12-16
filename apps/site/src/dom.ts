/** What the page's two demos share. */

export const escape = (text: string): string => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export const reducedMotion = (): boolean => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Settles the first time a good part of `el` is in the window. */
export const whenSeen = (el: HTMLElement): Promise<void> =>
  new Promise((arrived) => {
    const look = (): void => {
      const { top, bottom, height } = el.getBoundingClientRect();
      // A third of it showing is enough to start.
      if (top > innerHeight - height / 3 || bottom < height / 3) return;
      removeEventListener("scroll", look);
      removeEventListener("resize", look);
      arrived();
    };
    addEventListener("scroll", look, { passive: true });
    addEventListener("resize", look);
    look();
  });
