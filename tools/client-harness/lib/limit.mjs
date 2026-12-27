const limit = 180_000;

// Work that hangs is abandoned here. The caller then closes its browser, which ends its waits.
export async function withLimit(work, milliseconds = limit) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Not finished in ${milliseconds / 1000} seconds`)), milliseconds);
  });
  work.catch(() => {});
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
