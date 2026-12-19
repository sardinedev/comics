/**
 * Synthetic, non-functional ATProto signing key for auth tests. Every private
 * JWK member (RFC 7518) is set and tagged "private-", so a test can assert
 * none of them leaks into metadata or logs by searching for that tag.
 */
export const PRIVATE_JWK_FIELDS = [
	"d",
	"p",
	"q",
	"dp",
	"dq",
	"qi",
	"oth",
	"k",
] as const;

export const PUBLIC_JWK_MEMBERS = {
	kty: "EC",
	crv: "P-256",
	x: "synthetic-x",
	y: "synthetic-y",
} as const;

export const syntheticPrivateJwk = {
	...PUBLIC_JWK_MEMBERS,
	d: "private-d",
	p: "private-p",
	q: "private-q",
	dp: "private-dp",
	dq: "private-dq",
	qi: "private-qi",
	oth: [{ r: "private-r", d: "private-oth-d", t: "private-t" }],
	k: "private-k",
};
