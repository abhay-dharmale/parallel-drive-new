// Runs one React hook without a renderer: state, refs, memo and
// effects behave as in React; effects run after each render and
// state changes re-render until settled.
function createHookRunner() {
  let slots = [];
  let i = 0;
  let dirty = false;
  let effects = [];
  const slot = (init) => {
    const at = i++;
    if (!(at in slots)) slots[at] = init();
    return slots[at];
  };
  const changed = (a, b) => !a || !b || a.length !== b.length || a.some((v, k) => !Object.is(v, b[k]));
  const react = {
    useState(initial) {
      const s = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
      s.set ??= (next) => {
        const value = typeof next === 'function' ? next(s.value) : next;
        if (Object.is(value, s.value)) return;
        s.value = value;
        dirty = true;
      };
      return [s.value, s.set];
    },
    useRef: (initial) => slot(() => ({ current: initial })),
    useMemo(fn, deps) {
      const s = slot(() => ({}));
      if (changed(s.deps, deps)) Object.assign(s, { value: fn(), deps });
      return s.value;
    },
    useCallback: (fn, deps) => react.useMemo(() => fn, deps),
    useEffect(fn, deps) {
      const s = slot(() => ({}));
      if (!deps || changed(s.deps, deps)) effects.push({ s, fn });
      s.deps = deps;
    },
  };
  let hook;
  let args;
  let result;
  const settle = () => {
    let guard = 0;
    do {
      if (++guard > 50) throw new Error('render loop');
      dirty = false;
      i = 0;
      effects = [];
      result = hook(args);
      for (const { s, fn } of effects) {
        s.cleanup?.();
        s.cleanup = fn() ?? undefined;
      }
    } while (dirty);
    return result;
  };
  return {
    react,
    render(nextHook, nextArgs) { hook = nextHook; args = nextArgs; return settle(); },
    update(patch) { args = { ...args, ...patch }; return settle(); },
    /** Re-render if async work changed state. */
    flush() { return dirty ? settle() : result; },
    unmount() { for (const s of slots) s?.cleanup?.(); slots = []; },
  };
}
module.exports = { createHookRunner };
