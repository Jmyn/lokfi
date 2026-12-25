# Supported Banks

## Current Support

| Bank | Debit | Credit | CSV | Notes |
| ---- | ----- | ------ | --- | ----- |
| **OCBC** | — | ✅ | ✅ | PDF credit/debit statements & CSV transaction history |
| **Citibank** | — | ✅ | Planned | Singapore credit card statements in SGD (PDF) |
| **UOB** | — | ✅ | Planned | Credit card statements (PDF) |
| **American Express (AMEX)** | — | ✅ | — | Singapore credit card statements (PDF) |
| **Crypto.com** | ✅ | — | ✅ | CSV card transaction history |
| **DBS / POSB** | Planned | Planned | Planned | Phase 2 |
| **Standard Chartered** | Planned | Planned | Planned | Phase 4 |
| **Generic CSV** | ✅ | — | ✅ | Customizable in-app generic CSV parser |
| **Generic PDF** | — | — | — | Fallback for unsupported banks |

## Parser Notes

### OCBC
- **PDF**: Supports both credit card and debit account statements
- **CSV**: Supports transaction history exports
- Parser auto-detection checks for OCBC-specific header patterns

### Citibank

Lokfi auto-detects Singapore credit card statements in SGD as **Citibank Credit PDF**. It imports purchases, fees, payments, and refunds across all transaction pages.

### UOB

Lokfi detects UOB credit card statements as **UOB Credit PDF**.

### American Express (AMEX)

Lokfi detects American Express Singapore credit card statements as **Amex Credit PDF**.

### Crypto.com
- **CSV**: Supports card transaction history exports
- Ensure your export includes all required columns (date, description, amount, etc.)

### Generic CSV
For banks not explicitly supported, Lokfi provides a configurable CSV parser:
1. When importing, select "Generic CSV" as the parser
2. Map the CSV columns to Lokfi's expected fields (date, description, amount)
3. The parser will remember your mapping for future imports

## Requesting a Bank

If your bank isn't supported, you can:

1. Open a [feature request on GitHub](https://github.com/jmyn/lokfi/issues)
2. Submit a sample anonymized statement (see `@lokfi/parser-seed` package)
3. Contribute a parser — the parser-core package is designed to be extensible
