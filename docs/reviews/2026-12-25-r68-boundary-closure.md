# R68 boundary integration gates

Base: `c6e644f7d07546173fe8bef410967950529b704a`.
R67 candidate: `a8d1880d68c34d45b9e07e8fecc6fc3e350cec11`.
First correction: `15f1750f87cae3ebcf2731bd214883a25d6a28b2`
(tree `230c2d8f90e94278ad4205428a871b80f0ef09de`).
Final code: `06ef6706b2404b9ccdf27e70643605c57b00ebe0`
(tree `6d217fa83e9fb8a1afc3c99e2b5d97c28d39ea5b`).

## B1: deadline and backpressure

Independent review reproduced stalled stdout and raw socket notification and
error sends after request retirement. The first correction bounded stdio but
left raw socket and wrapped error sends pending. The final correction bounds
each socket write and each boundary send, including errors and notifications;
timeout closes the transport and rejects outstanding writes. The bridge
aborts pending writes on closure. Independent synthetic probes at the final
code settled and closed in all prior stalled cases. B1 reviewer: r68_deadline,
35/35 focused tests passed. This covers the authenticated Unix transport and
documented synthetic stdio adapter; it does not qualify production stdio.

## B2: correlation and cancellation

Independent probes found an old translated zero-ID response could collide
with a later negative ID and that completed IPC IDs could be reused. The
correction retains private IDs and retires completed and canceled wire IDs,
with bounded lifetime admission. The independent r68_correlation review
passed zero, negative, string, duplicate, cancellation, reuse, cap and
closure checks. The SDK and host trust limits remain as documented in R67.

## Disposition

Corrected candidate ready for Co-Owner review. No live credentials, real
client, native operation, production registration or merge was performed.
