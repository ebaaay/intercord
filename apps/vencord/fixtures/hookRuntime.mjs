// Runs one plugin hook without React or a DOM: state per call position, effects
// with dependencies, and a new render after a state change. For tests only.
export function createHookRuntime(schedule = setImmediate) {
    const slots = [];
    let position = 0, render, pending = false, mounted = true, view;
    const slot = make => slots[position++] ??= make();
    const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
    function update() {
        if (pending || !mounted) return;
        pending = true;
        schedule(() => {
            pending = false;
            if (mounted) run();
        });
    }
    function run() {
        position = 0;
        view = render();
        return view;
    }
    function useEffect(effect, deps) {
        const state = slot(() => ({}));
        if (same(state.deps, deps)) return;
        state.cleanup?.();
        Object.assign(state, { deps, cleanup: effect() });
    }
    return {
        react: {
            useState(initial) {
                const state = slot(() => ({ value: typeof initial === "function" ? initial() : initial }));
                state.set ??= value => {
                    const next = typeof value === "function" ? value(state.value) : value;
                    if (Object.is(next, state.value)) return;
                    state.value = next;
                    update();
                };
                return [state.value, state.set];
            },
            useRef: value => slot(() => ({ current: value })),
            useMemo(make, deps) {
                const state = slot(() => ({}));
                if (!same(state.deps, deps)) Object.assign(state, { deps, value: make() });
                return state.value;
            },
            useEffect, useLayoutEffect: useEffect
        },
        mount(hook) {
            render = hook;
            return run();
        },
        get view() { return view; },
        unmount() {
            mounted = false;
            for (const state of slots) state?.cleanup?.();
        }
    };
}
