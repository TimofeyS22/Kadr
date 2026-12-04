// The document supplies the absolute URL because the bootstrap runs from a blob.
self.onmessage = ({ data: url }) => {
  self.onmessage = null;
  void import(url).then(
    () => postMessage({ started: true }),
    (error) => postMessage({ started: false, error: String(error) }),
  );
};
