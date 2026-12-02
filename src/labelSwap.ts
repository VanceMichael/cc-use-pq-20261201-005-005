// Compatibility entry point for the mislabeled-tag review workflow.
// The implementation lives in ./labelReview.js; this module re-exports it so
// callers using the label-swap vocabulary can import from either path.
export * from './labelReview.js';
