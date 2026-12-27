// Obsidian's review checks styles too, but doesn't publish its rules. These are the ones known to be among them.
export default {
  extends: 'stylelint-config-recommended',
  rules: { 'selector-pseudo-class-disallowed-list': ['has'], 'declaration-no-important': true, 'no-descending-specificity': null },
}
