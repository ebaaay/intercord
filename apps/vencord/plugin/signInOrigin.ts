// The one sign-in service this build trusts, run by the Intercord project.
// Set it before building to an HTTPS origin on port 443 without a trailing
// slash. It is part of the build: no setting, host, metadata or renderer
// can change it. The project has not chosen its address yet, so ordinary builds
// have no member sign-in, and an invalid value counts as none.
export const signInOrigin: string | undefined = undefined;
