/** Whether a file is one that runners look for tests in, by its name. */
export const isTestFile = (path: string) =>
  /[._-](?:test|spec)s?\.[cm]?[jt]sx?$/i.test(path) ||
  /(?:^|\/)(?:__tests__|tests?|specs?|e2e)\/(?:.*\/)?[^/]+\.[cm]?[jt]sx?$/i.test(path) ||
  /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/.test(path) ||
  path.endsWith('_test.go')
