package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/big"

	"filippo.io/edwards25519"
)

var order, _ = new(big.Int).SetString("7237005577332262213973186563042994240857116359379907606001950938285454250989", 10)

func mustPoint(hexstring string) *edwards25519.Point {
	b, err := hex.DecodeString(hexstring)
	if err != nil {
		panic(err)
	}
	p, err := edwards25519.NewIdentityPoint().SetBytes(b)
	if err != nil {
		panic(err)
	}
	return p
}

func scalarFromBE(b []byte) *edwards25519.Scalar {
	if len(b) != 32 {
		panic("scalar length")
	}
	le := make([]byte, 32)
	for i := range b {
		le[31-i] = b[i]
	}
	s, err := edwards25519.NewScalar().SetCanonicalBytes(le)
	if err != nil {
		panic(err)
	}
	return s
}

func scalarFromLE(v *big.Int) *edwards25519.Scalar {
	be := v.FillBytes(make([]byte, 32))
	le := make([]byte, 32)
	for i := range be {
		le[31-i] = be[i]
	}
	s, err := edwards25519.NewScalar().SetCanonicalBytes(le)
	if err != nil {
		panic(err)
	}
	return s
}

func passwordScalar(code string) *edwards25519.Scalar {
	h := sha512.Sum512(append([]byte("distance-pair-v1-password\x00"), []byte(code)...))
	le := make([]byte, len(h))
	for i := range h {
		le[len(h)-1-i] = h[i]
	}
	v := new(big.Int).SetBytes(le)
	v.Mod(v, order)
	return scalarFromLE(v)
}

func serlen(b []byte) []byte {
	out := make([]byte, 8+len(b))
	binary.LittleEndian.PutUint64(out[:8], uint64(len(b)))
	copy(out[8:], b)
	return out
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

func hmacSHA256(key, msg []byte) []byte {
	h := hmac.New(sha256.New, key)
	h.Write(msg)
	return h.Sum(nil)
}

func hexb(b []byte) string { return hex.EncodeToString(b) }

func seal(key, nonce, plaintext []byte) []byte {
	block, err := aes.NewCipher(key)
	if err != nil {
		panic(err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		panic(err)
	}
	return append(append([]byte{}, nonce...), gcm.Seal(nil, nonce, plaintext, nil)...)
}

func sealedExamples(key []byte, clientName string) ([]byte, []byte) {
	clientPub := bytes.Repeat([]byte{0x11}, 32)
	agentPub := bytes.Repeat([]byte{0x07}, 32)
	spki := bytes.Repeat([]byte{0x09}, 32)
	clientNonce := bytes.Repeat([]byte{0x01}, 12)
	agentNonce := bytes.Repeat([]byte{0x04}, 12)
	return seal(key, clientNonce, append(clientPub, []byte(clientName)...)),
		seal(key, agentNonce, append(agentPub, spki...))
}

func main() {
	M := mustPoint("d048032c6ea0b6d697ddc2e86bda85a33adac920f1bf18e1b0c6d166a5cecdaf")
	N := mustPoint("d3bfb518f44f3430f29d0c92af503865a1ed3281dc69b35dd868ba85f886c4ab")
	xb, _ := hex.DecodeString("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	yb, _ := hex.DecodeString("00202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e")
	x, y := scalarFromBE(xb), scalarFromBE(yb)
	w := passwordScalar("482916")

	pA := edwards25519.NewIdentityPoint().Add(edwards25519.NewGeneratorPoint().ScalarBaseMult(x), edwards25519.NewIdentityPoint().ScalarMult(w, M)).Bytes()
	pB := edwards25519.NewIdentityPoint().Add(edwards25519.NewGeneratorPoint().ScalarBaseMult(y), edwards25519.NewIdentityPoint().ScalarMult(w, N)).Bytes()

	pBpoint := mustPoint(hexb(pB))
	unblindedB := edwards25519.NewIdentityPoint().Subtract(pBpoint, edwards25519.NewIdentityPoint().ScalarMult(w, N))
	K := edwards25519.NewIdentityPoint().MultByCofactor(edwards25519.NewIdentityPoint().ScalarMult(x, unblindedB)).Bytes()

	session := "test-session-0001"
	clientName := "Vector Client"
	tt := []byte{}
	for _, part := range [][]byte{[]byte("distance-client"), []byte("distance-agent"), pA, []byte(clientName), pB, []byte(session)} {
		tt = append(tt, serlen(part)...)
	}
	transcript := sha256.Sum256(tt)
	confirmKey := hkdfSHA256(K, []byte("distance-pair-v1"), []byte("confirm"), 32)
	sealKey := hkdfSHA256(K, []byte("distance-pair-v1"), []byte("seal"), 32)
	confirmA := hmacSHA256(confirmKey, append([]byte("A"), transcript[:]...))
	confirmB := hmacSHA256(confirmKey, append([]byte("B"), transcript[:]...))

	wbe := make([]byte, 32)
	// Scalar.Bytes is little-endian; reverse for the vector's big-endian scalar.
	wle := w.Bytes()
	for i := range wle {
		wbe[31-i] = wle[i]
	}
	sealedA, sealedB := sealedExamples(sealKey, clientName)
	out := map[string]string{
		"format":             "distance-pairing-vector-v1-deviation",
		"code":               "482916",
		"x_scalar_be":        hexb(xb),
		"y_scalar_be":        hexb(yb),
		"password_scalar_be": hexb(wbe),
		"pake_msg_A":         hexb(pA),
		"pake_msg_B":         hexb(pB),
		"K":                  hexb(K),
		"session_id":         session,
		"client_name":        clientName,
		"transcript_sha256":  hexb(transcript[:]),
		"k_confirm":          hexb(confirmKey),
		"k_seal":             hexb(sealKey),
		"confirm_A":          hexb(confirmA),
		"confirm_B":          hexb(confirmB),
		"client_pubkey":      hexb(bytes.Repeat([]byte{0x11}, 32)),
		"client_nonce":       hexb(bytes.Repeat([]byte{0x01}, 12)),
		"sealed_A":           hexb(sealedA),
		"agent_pubkey":       hexb(bytes.Repeat([]byte{0x07}, 32)),
		"agent_spki":         hexb(bytes.Repeat([]byte{0x09}, 32)),
		"agent_nonce":        hexb(bytes.Repeat([]byte{0x04}, 12)),
		"sealed_B":           hexb(sealedB),
	}
	j, _ := json.MarshalIndent(out, "", "  ")
	fmt.Println(string(j))
}
