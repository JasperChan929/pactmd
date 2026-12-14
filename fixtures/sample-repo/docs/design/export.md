# CSV Export Design

## Background Context

Line 1 of background overview explaining reporting requirements.
Line 2 covering supported UTF-8 encoding for spreadsheet tools.
Line 3 describing comma sanitization rules for display names.
Line 4 explaining decimal precision expectations for numeric fields.
Line 5 outlining header naming stability guarantees.
Line 6 noting compatibility with Excel and Google Sheets.
Line 7 explaining memory bounds for single-batch exports.
Line 8 noting that empty result sets still emit a header row.
Line 9 documenting timezone neutrality for raw row exports.
Line 10 summarizing operator observability expectations.

## Export Pipeline

The exporter in `src/export/csv.ts` formats rows into comma-separated lines with an `id,name,amount` header.

## Legacy Batch Compatibility

Legacy batch jobs referenced `src/legacy/batch_v1.ts` during the initial transition window.
