/**
 * Which UI surface this tab has run — drives whether a new build needs it to
 * reload (see ReloadPrompt). A tab starts as 'desktop'; the first time the
 * mobile tree mounts it becomes 'mobile' for the rest of its life (it then
 * holds mobile code, which every mobile change invalidates).
 */
let mobileMounted = false;

export function markMobileSurface(): void {
  mobileMounted = true;
}

export function currentSurface(): 'mobile' | 'desktop' {
  return mobileMounted ? 'mobile' : 'desktop';
}
