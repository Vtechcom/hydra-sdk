---
'@hydra-sdk/core': patch
---

Fix `DemeterProvider`: use the documented `dmtr.host` URL (with `baseURL` override), send the key via the `dmtr-api-key` header instead of the subdomain, stop logging the AxiosError, and throw `ProviderHttpError` (404 only returns `[]`) instead of swallowing 401/403/429/5xx.
