// The Ed25519 public key (SPKI PEM) that checks SHA256SUMS.txt.sig of every release. The release
// workflow signs SHA256SUMS.txt with the matching private key (a repository secret that never leaves
// GitHub Actions).
//
// null would mean "no key": every signature check fails (error code "unverified"), so no update could
// be downloaded or installed. Tests use throwaway keys, never this one.
// Keep the file name and the export name: the release tooling imports UPDATE_PUBLIC_KEY_PEM by name.
export const UPDATE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAYjCAOZVs2FoouCBIvR0JIjLTv9qqU+89N9YLgXqC+Ms=
-----END PUBLIC KEY-----
`;
