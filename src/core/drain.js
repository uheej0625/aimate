/** Bound shutdown even if a transport or model ignores cancellation. */
export async function drain(work, timeoutMs = 5000) {
  let timer;
  try {
    return await Promise.race([
      Promise.allSettled([...work]).then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
