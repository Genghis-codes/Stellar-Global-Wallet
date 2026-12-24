# Idempotency-Key Header Support (issue #42)

**GitHub Issue:** [#42](https://github.com/Genghis-codes/Stellar-Global-Wallet/issues/42)

## Summary

`POST /api/v1/wallet/submit` (client-signed XDR, `src/routes/clientSigning.ts`)
accepts the idempotency key either as the standard `Idempotency-Key` header
([IETF draft](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency/))
or as the `idempotencyKey` body field. Both are optional strings of 1 to 255
characters.

The deprecated server-signing routes in `src/routes/wallet.ts` (for example
`POST /api/v1/wallet/send`) still read the key from the body only.

## Request contract

```http
POST /api/v1/wallet/submit HTTP/1.1
Authorization: Bearer <jwt>
Idempotency-Key: 01HQK8V5XZYA3B7PNMT6GWD2J1
Content-Type: application/json

{ "signedXdr": "AAAA..." }
```

If both the header and the body field are sent, the header wins
(`req.header("Idempotency-Key") ?? req.body.idempotencyKey`); there is no
conflict error. Without a key the request is not idempotency-protected.

## Behaviour

Keys are scoped to the transaction's source account and stored for 24 hours
(`IDEMPOTENCY_TTL_MS` in `src/services/idempotency.ts`) together with a
fingerprint of the request body.

| Case | Result |
|------|--------|
| Same key, same body, first request finished | The stored result is replayed; nothing is resubmitted |
| Same key, different body | `422 IDEMPOTENCY_KEY_REUSED` |
| Same key while the first request is still running | `409 IDEMPOTENCY_KEY_IN_FLIGHT` (retry later) |

## CORS

`app.ts` configures `cors({ origin, credentials: true })` without an explicit
`allowedHeaders` list, so the `cors` package reflects the headers the browser
requests in its preflight, including `Idempotency-Key`.

## OpenAPI

`backend/openapi.yaml` does not document the `Idempotency-Key` header yet.

---

## Related issues

- [#2 - Add POST /api/v1/wallet/submit for submitting client-signed transaction XDR](https://github.com/Genghis-codes/Stellar-Global-Wallet/issues/2)

## Resources

- [IETF Idempotency-Key header draft](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency/)
- [OpenAPI 3.1 specification](https://spec.openapis.org/oas/v3.1.0)
