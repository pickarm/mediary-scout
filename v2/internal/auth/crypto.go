package auth

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"golang.org/x/crypto/scrypt"
)

// 与老库 packages/workflow/src/auth/password.ts 严格对齐的 scrypt 参数（Node 默认值）。
const (
	scryptN      = 16384
	scryptR      = 8
	scryptP      = 1
	scryptKeyLen = 64
	saltBytes    = 16
	sessionBytes = 24
)

// 与老库 packages/workflow/src/strm/strm-store.ts 严格对齐的 AES-256-GCM 密文参数。
const (
	SecretCipherPrefix        = "enc:v1:"
	secretKeyDerivationDomain = "xunying:strm-secret:v1:"
	aesGCMIVBytes             = 12
	aesGCMAuthTagBytes        = 16
)

var (
	// 纯掩码占位符（例如 ***、****、•••1234）
	pureMaskPlaceholderRe = regexp.MustCompile(`^(\*{3,}|•{3,})[^*•\s]{0,4}$`)
	// 首尾保留掩码占位符（例如 p@****rd!#，匹配 maskStrmSecret 输出格式）
	partialMaskPlaceholderRe = regexp.MustCompile(`^[^\s]{1,2}\*{4}[^\s]{1,4}$`)
)

// HashPassword 使用与 Node.js scrypt 比特级兼容的参数生成密码哈希。
// 存储格式：scrypt:<16B-saltHex>:<64B-keyHex>。
func HashPassword(plain string) (string, error) {
	salt := make([]byte, saltBytes)
	if _, err := rand.Read(salt); err != nil {
		return "", fmt.Errorf("生成密码盐值失败: %w", err)
	}
	key, err := scrypt.Key([]byte(plain), salt, scryptN, scryptR, scryptP, scryptKeyLen)
	if err != nil {
		return "", fmt.Errorf("计算 scrypt 密码哈希失败: %w", err)
	}
	return "scrypt:" + hex.EncodeToString(salt) + ":" + hex.EncodeToString(key), nil
}

// VerifyPassword 常量时间校验明文密码与 scrypt:<saltHex>:<keyHex> 哈希是否匹配。
func VerifyPassword(plain, stored string) bool {
	parts := strings.Split(stored, ":")
	if len(parts) != 3 || parts[0] != "scrypt" {
		return false
	}
	salt, err := hex.DecodeString(parts[1])
	if err != nil || len(salt) == 0 {
		return false
	}
	expected, err := hex.DecodeString(parts[2])
	if err != nil || len(expected) != scryptKeyLen {
		return false
	}
	actual, err := scrypt.Key([]byte(plain), salt, scryptN, scryptR, scryptP, scryptKeyLen)
	if err != nil || len(actual) != len(expected) {
		return false
	}
	return subtle.ConstantTimeCompare(actual, expected) == 1
}

// GenerateSessionID 生成随机不透明会话 ID（格式：sess_<24B 随机十六进制>）。
func GenerateSessionID() string {
	buf := make([]byte, sessionBytes)
	if _, err := rand.Read(buf); err != nil {
		panic(fmt.Errorf("生成随机会话 ID 失败: %w", err))
	}
	return "sess_" + hex.EncodeToString(buf)
}

// SignSession 使用 HMAC-SHA256 对会话 ID 签名，返回 <sessionID>.<hmacHex>。
func SignSession(sessionID, secret string) string {
	return sessionID + "." + computeSessionHMAC(sessionID, secret)
}

// VerifySession 常量时间校验签名 Cookie，成功时返回原始 sessionID。
func VerifySession(cookieVal, secret string) (string, bool) {
	dot := strings.LastIndexByte(cookieVal, '.')
	if dot <= 0 || dot == len(cookieVal)-1 {
		return "", false
	}
	sessionID := cookieVal[:dot]
	signature := cookieVal[dot+1:]
	expected := computeSessionHMAC(sessionID, secret)
	if len(signature) != len(expected) {
		return "", false
	}
	if subtle.ConstantTimeCompare([]byte(signature), []byte(expected)) != 1 {
		return "", false
	}
	return sessionID, true
}

func computeSessionHMAC(value, secret string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(value))
	return hex.EncodeToString(mac.Sum(nil))
}

func deriveAES256Key(masterSecret string) []byte {
	h := sha256.New()
	_, _ = h.Write([]byte(secretKeyDerivationDomain))
	_, _ = h.Write([]byte(masterSecret))
	return h.Sum(nil)
}

// EncryptSecret 使用与老库 STRM 凭据存储兼容的 AES-256-GCM 加密敏感字符串。
// 密文格式：enc:v1:<12B-ivHex>:<16B-authTagHex>:<cipherHex>。
func EncryptSecret(plain, masterSecret string) (string, error) {
	secret := strings.TrimSpace(masterSecret)
	if secret == "" {
		return "", errors.New("缺少敏感凭据加解密主密钥")
	}
	key := deriveAES256Key(secret)
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", fmt.Errorf("初始化 AES 密钥失败: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", fmt.Errorf("初始化 GCM 模式失败: %w", err)
	}
	iv := make([]byte, aesGCMIVBytes)
	if _, err := rand.Read(iv); err != nil {
		return "", fmt.Errorf("生成加密随机 IV 失败: %w", err)
	}
	sealed := gcm.Seal(nil, iv, []byte(plain), nil)
	if len(sealed) < aesGCMAuthTagBytes {
		return "", errors.New("GCM 加密结果长度异常")
	}
	cipherBytes := sealed[:len(sealed)-aesGCMAuthTagBytes]
	authTag := sealed[len(sealed)-aesGCMAuthTagBytes:]
	return SecretCipherPrefix +
		hex.EncodeToString(iv) + ":" +
		hex.EncodeToString(authTag) + ":" +
		hex.EncodeToString(cipherBytes), nil
}

// DecryptSecret 解密 enc:v1:<ivHex>:<authTagHex>:<cipherHex> 格式的 AES-256-GCM 密文。
func DecryptSecret(ciphertext, masterSecret string) (string, error) {
	if !strings.HasPrefix(ciphertext, SecretCipherPrefix) {
		return "", errors.New("敏感凭据密文格式无效")
	}
	secret := strings.TrimSpace(masterSecret)
	if secret == "" {
		return "", errors.New("缺少敏感凭据加解密主密钥")
	}
	rest := ciphertext[len(SecretCipherPrefix):]
	parts := strings.Split(rest, ":")
	if len(parts) != 3 {
		return "", errors.New("敏感凭据密文分段损坏")
	}
	ivHex, tagHex, payloadHex := parts[0], parts[1], parts[2]
	if ivHex == "" || tagHex == "" {
		return "", errors.New("敏感凭据密文校验参数缺失")
	}
	iv, err := hex.DecodeString(ivHex)
	if err != nil || len(iv) != aesGCMIVBytes {
		return "", errors.New("敏感凭据密文 IV 损坏或长度异常")
	}
	authTag, err := hex.DecodeString(tagHex)
	if err != nil || len(authTag) != aesGCMAuthTagBytes {
		return "", errors.New("敏感凭据密文 AuthTag 损坏或长度异常")
	}
	var payload []byte
	if payloadHex != "" {
		payload, err = hex.DecodeString(payloadHex)
		if err != nil {
			return "", errors.New("敏感凭据密文十六进制编码损坏")
		}
	}
	combined := make([]byte, 0, len(payload)+len(authTag))
	combined = append(combined, payload...)
	combined = append(combined, authTag...)

	key := deriveAES256Key(secret)
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", fmt.Errorf("初始化 AES 密钥失败: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", fmt.Errorf("初始化 GCM 模式失败: %w", err)
	}
	plain, err := gcm.Open(nil, iv, combined, nil)
	if err != nil {
		return "", fmt.Errorf("敏感凭据解密校验失败: %w", err)
	}
	return string(plain), nil
}

// MaskSecret 生成用于界面回显的脱敏掩码（绝不暴露原文）。
func MaskSecret(plain string) string {
	v := strings.TrimSpace(plain)
	if v == "" {
		return ""
	}
	runes := []rune(v)
	if len(runes) <= 4 {
		return "****"
	}
	if len(runes) <= 8 {
		return string(runes[:1]) + "****" + string(runes[len(runes)-1:])
	}
	return string(runes[:2]) + "****" + string(runes[len(runes)-4:])
}

// IsMaskedPlaceholder 检测输入是否为前端回显的脱敏占位符，防止误覆盖原密钥。
func IsMaskedPlaceholder(s string) bool {
	trimmed := strings.TrimSpace(s)
	if trimmed == "" {
		return false
	}
	return pureMaskPlaceholderRe.MatchString(trimmed) || partialMaskPlaceholderRe.MatchString(trimmed)
}
