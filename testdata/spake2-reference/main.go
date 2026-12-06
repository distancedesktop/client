package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"

	fiedwards "filippo.io/edwards25519"
)

var b64 = base64.RawURLEncoding

var (
	spakeM = mustPoint("d048032c6ea0b6d697ddc2e86bda85a33adac920f1bf18e1b0c6d166a5cecdaf")
	spakeN = mustPoint("d3bfb518f44f3430f29d0c92af503865a1ed3281dc69b35dd868ba85f886c4ab")
)

type vectorFile struct {
	Description        string `json:"description"`
	PasswordScalar     string `json:"password_scalar"`
	TranscriptFormat   string `json:"transcript_format"`
	SharedKeyFormat    string `json:"shared_key_format"`
	SealedFormat       string `json:"sealed_format"`
	Code               string `json:"code"`
	ClientRandom       string `json:"client_random_hex"`
	AgentRandom        string `json:"agent_random_hex"`
	ClientIdentitySeed string `json:"client_identity_seed_hex"`
	AgentIdentitySeed  string `json:"agent_identity_seed_hex"`
	ClientName         string `json:"client_name"`
	SessionID          string `json:"session_id"`
	PakeMsgA           string `json:"pake_msg_A"`
	PakeMsgB           string `json:"pake_msg_B"`
	SharedKeyK         string `json:"shared_key_K"`
	TranscriptSHA256   string `json:"transcript_sha256_hex"`
	KConfirm           string `json:"k_confirm"`
	KSeal              string `json:"k_seal"`
	ClientNonce        string `json:"client_nonce_hex"`
	AgentNonce         string `json:"agent_nonce_hex"`
	ClientPubkey       string `json:"client_pubkey"`
	AgentPubkey        string `json:"agent_pubkey"`
	AgentSPKIHash      string `json:"agent_tls_cert_spki_sha256_hex"`
	AgentCertHash      string `json:"agent_tls_cert_sha256_hex"`
	AuthNonce          string `json:"auth_nonce_hex"`
	AuthMessage        string `json:"auth_message_hex"`
	AgentAuthSig       string `json:"agent_auth_sig"`
	ClientAuthSig      string `json:"client_auth_sig"`
	ConfirmA           string `json:"confirm_A"`
	ConfirmB           string `json:"confirm_B"`
	SealedClient       string `json:"sealed_client"`
	SealedAgent        string `json:"sealed_agent"`
}

func mustPoint(hexstr string) *fiedwards.Point {
	b, err := hex.DecodeString(hexstr)
	if err != nil {
		panic(err)
	}
	p, err := new(fiedwards.Point).SetBytes(b)
	if err != nil {
		panic(err)
	}
	return p
}

func fixedBytes(n int, start byte) []byte {
	out := make([]byte, n)
	for i := range out {
		out[i] = start + byte(i)
	}
	return out
}

func passwordScalar(code string) *fiedwards.Scalar {
	digest := sha512.Sum512([]byte("distance-pair-v1-password\x00" + code))
	s, err := new(fiedwards.Scalar).SetUniformBytes(digest[:])
	if err != nil {
		panic(err)
	}
	return s
}

func spakeStart(code string, random64 []byte, agent bool) (*fiedwards.Scalar, *fiedwards.Scalar, []byte) {
	if len(random64) != 64 {
		panic("SPAKE2 randomness must be 64 bytes")
	}
	xy, err := new(fiedwards.Scalar).SetUniformBytes(random64)
	if err != nil {
		panic(err)
	}
	w := passwordScalar(code)
	blinding := spakeM
	if agent {
		blinding = spakeN
	}
	base := new(fiedwards.Point).ScalarBaseMult(xy)
	blind := new(fiedwards.Point).ScalarMult(w, blinding)
	msg := new(fiedwards.Point).Add(base, blind).Bytes()
	return w, xy, msg
}

func spakeFinish(xy, w *fiedwards.Scalar, selfMsg, peerMsg []byte, agent bool) []byte {
	if bytes.Equal(selfMsg, peerMsg) {
		panic("reflected SPAKE2 message")
	}
	peer, err := new(fiedwards.Point).SetBytes(peerMsg)
	if err != nil {
		panic(err)
	}
	unblinding := spakeN
	if agent {
		unblinding = spakeM
	}
	unblind := new(fiedwards.Point).ScalarMult(w, unblinding)
	core := new(fiedwards.Point).Subtract(peer, unblind)
	k := new(fiedwards.Point).ScalarMult(xy, core)
	k = new(fiedwards.Point).MultByCofactor(k)
	if k.Equal(fiedwards.NewIdentityPoint()) == 1 {
		panic("identity SPAKE2 shared point")
	}
	return k.Bytes()
}

func lengthPrefixed(dst, b []byte) []byte {
	var n [8]byte
	binary.LittleEndian.PutUint64(n[:], uint64(len(b)))
	dst = append(dst, n[:]...)
	return append(dst, b...)
}

func transcript(pakeA []byte, clientName, sessionID string, pakeB []byte) [32]byte {
	var buf []byte
	buf = lengthPrefixed(buf, []byte("distance-client"))
	buf = lengthPrefixed(buf, []byte("distance-agent"))
	buf = lengthPrefixed(buf, pakeA)
	buf = lengthPrefixed(buf, []byte(clientName))
	buf = lengthPrefixed(buf, pakeB)
	buf = lengthPrefixed(buf, []byte(sessionID))
	return sha256.Sum256(buf)
}

func hkdfSHA256(ikm, salt, info []byte, length int) []byte {
	prk := hmac.New(sha256.New, salt)
	prk.Write(ikm)
	key := prk.Sum(nil)
	out := []byte{}
	t := []byte{}
	for counter := byte(1); len(out) < length; counter++ {
		h := hmac.New(sha256.New, key)
		h.Write(t)
		h.Write(info)
		h.Write([]byte{counter})
		t = h.Sum(nil)
		out = append(out, t...)
	}
	return out[:length]
}

func confirmMAC(key []byte, side string, transcript [32]byte) []byte {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(side))
	h.Write(transcript[:])
	return h.Sum(nil)
}

func seal(key, nonce, plaintext []byte) []byte {
	block, err := aes.NewCipher(key)
	if err != nil {
		panic(err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		panic(err)
	}
	return append(append([]byte(nil), nonce...), gcm.Seal(nil, nonce, plaintext, nil)...)
}

func main() {
	clientRandom := fixedBytes(64, 0x10)
	agentRandom := fixedBytes(64, 0x70)
	clientSeed := fixedBytes(32, 0x20)
	agentSeed := fixedBytes(32, 0x40)
	clientNonce := fixedBytes(12, 0xa0)
	agentNonce := fixedBytes(12, 0xb0)
	spki := fixedBytes(32, 0xc0)
	cert := fixedBytes(32, 0xd0)
	authNonce := fixedBytes(32, 0xe0)
	clientPriv := ed25519.NewKeyFromSeed(clientSeed)
	agentPriv := ed25519.NewKeyFromSeed(agentSeed)
	clientPub := clientPriv.Public().(ed25519.PublicKey)
	agentPub := agentPriv.Public().(ed25519.PublicKey)
	code := "123456"
	clientName := "Vector Client"
	sessionID := "AAECAwQFBgcICQoLDA0ODw"

	clientW, clientX, msgA := spakeStart(code, clientRandom, false)
	agentW, agentY, msgB := spakeStart(code, agentRandom, true)
	sharedClient := spakeFinish(clientX, clientW, msgA, msgB, false)
	sharedAgent := spakeFinish(agentY, agentW, msgB, msgA, true)
	if !bytes.Equal(sharedClient, sharedAgent) {
		panic("vector sides disagree")
	}

	kConfirm := hkdfSHA256(sharedClient, []byte("distance-pair-v1"), []byte("confirm"), 32)
	kSeal := hkdfSHA256(sharedClient, []byte("distance-pair-v1"), []byte("seal"), 32)
	tr := transcript(msgA, clientName, sessionID, msgB)
	clientPlaintext := append(append([]byte(nil), clientPub...), []byte(clientName)...)
	agentPlaintext := append(append(append([]byte(nil), agentPub...), spki...), cert...)
	authMessage := append(append(append([]byte("distance-auth-v1"), authNonce...), spki...), cert...)

	out := vectorFile{
		Description:        "distance-pair-v1 SPAKE2-edwards25519 interop vector",
		PasswordScalar:     "w = ed25519 scalar from SHA-512(\"distance-pair-v1-password\\0\" || ASCII code), interpreted little-endian and reduced modulo the group order",
		TranscriptFormat:   "SHA-256 of uint64-le length-prefixed fields: distance-client, distance-agent, pake_msg_A, client_name, pake_msg_B, session_id",
		SharedKeyFormat:    "compressed edwards25519 shared point K after cofactor multiplication, used directly as HKDF input",
		SealedFormat:       "base64url(nonce || AES-256-GCM ciphertext || tag), nonce 12 bytes",
		Code:               code,
		ClientRandom:       hex.EncodeToString(clientRandom),
		AgentRandom:        hex.EncodeToString(agentRandom),
		ClientIdentitySeed: hex.EncodeToString(clientSeed),
		AgentIdentitySeed:  hex.EncodeToString(agentSeed),
		ClientName:         clientName,
		SessionID:          sessionID,
		PakeMsgA:           b64.EncodeToString(msgA),
		PakeMsgB:           b64.EncodeToString(msgB),
		SharedKeyK:         b64.EncodeToString(sharedClient),
		TranscriptSHA256:   hex.EncodeToString(tr[:]),
		KConfirm:           b64.EncodeToString(kConfirm),
		KSeal:              b64.EncodeToString(kSeal),
		ClientNonce:        hex.EncodeToString(clientNonce),
		AgentNonce:         hex.EncodeToString(agentNonce),
		ClientPubkey:       b64.EncodeToString(clientPub),
		AgentPubkey:        b64.EncodeToString(agentPub),
		AgentSPKIHash:      hex.EncodeToString(spki),
		AgentCertHash:      hex.EncodeToString(cert),
		AuthNonce:          hex.EncodeToString(authNonce),
		AuthMessage:        hex.EncodeToString(authMessage),
		AgentAuthSig:       b64.EncodeToString(ed25519.Sign(agentPriv, authMessage)),
		ClientAuthSig:      b64.EncodeToString(ed25519.Sign(clientPriv, authMessage)),
		ConfirmA:           b64.EncodeToString(confirmMAC(kConfirm, "A", tr)),
		ConfirmB:           b64.EncodeToString(confirmMAC(kConfirm, "B", tr)),
		SealedClient:       b64.EncodeToString(seal(kSeal, clientNonce, clientPlaintext)),
		SealedAgent:        b64.EncodeToString(seal(kSeal, agentNonce, agentPlaintext)),
	}
	j, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		panic(err)
	}
	fmt.Println(string(j))
}
