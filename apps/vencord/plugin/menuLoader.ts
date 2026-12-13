// Discord can bind the renderer independently while a chunk is loading. Only
// share the in-flight request, so a failed load never poisons future clicks.
export function menuLoader(isBound: () => boolean, load: () => Promise<boolean>) {
    let pending: Promise<boolean> | undefined;
    return () => {
        if (isBound()) return Promise.resolve(true);
        return pending ??= Promise.resolve().then(load).then(isBound, isBound)
            .finally(() => { pending = undefined; });
    };
}
