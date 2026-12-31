<?php
declare(strict_types=1);

namespace Ontos\LegacyShop;

use Closure;
use PDO;
use RuntimeException;
use SensitiveParameter;

/**
 * Run in the PHP shop, not in Symmy. Call only for a retail customer who opted in,
 * after a fresh password login (including the shop's CSRF, throttle and MFA checks).
 * Use the authenticated id, not an id from the form. Never call from a cookie or link login.
 *
 * $receipt = startPortalEnrollment($pdo, $user['id'], $displayName, $values['password'],
 *     storefrontEnrollment($apiOrigin, $storefrontToken, $_SERVER['HTTP_ORIGIN'], $migrationKey));
 *
 * Use bin2hex(random_bytes(16)) once per customer and reuse it on retry. Store the receipt against
 * that shop id. A receipt is not a session or proof of ownership of a Symmy customer profile.
 * A null result requires normal enrollment or recovery, never a weaker check. A receipt can
 * still need email verification. Check GET /storefront/v1/customer-enrollments/{attemptId}
 * for completion. An EXISTING receipt does not mean this password was installed; never reset
 * an existing account here. Retire the migration offer after completion.
 */
function startPortalEnrollment(
    PDO $shop,
    int|string $authenticatedId,
    string $displayName,
    #[SensitiveParameter] string $password,
    #[SensitiveParameter] Closure $enroll,
): ?array {
    // The portal counts UTF-16 code units. Never trim, escape or truncate its password.
    if (strlen($password) > 384 || !mb_check_encoding($password, 'UTF-8') || str_contains($password, "\0")) {
        return null;
    }
    $length = strlen(mb_convert_encoding($password, 'UTF-16LE', 'UTF-8')) / 2;
    if ($length < 12 || $length > 128) {
        return null;
    }

    // A login name can resolve to several rows. Never select by the first matching password,
    // or turn a shared mailbox into one person's portal account.
    $statement = $shop->prepare(<<<'SQL'
        SELECT c.email, c.password FROM customer c
        WHERE c.id = ? AND c.deleted = 0 AND NOT EXISTS (
            SELECT 1 FROM customer other WHERE other.deleted = 0 AND other.id <> c.id
            AND LOWER(TRIM(other.email)) = LOWER(TRIM(c.email))
        )
        SQL);
    $statement->execute([$authenticatedId]);
    $row = $statement->fetch(PDO::FETCH_ASSOC);
    if (!$row || !is_string($row['password']) || !filter_var($row['email'], FILTER_VALIDATE_EMAIL)) {
        return null;
    }

    // Reproduce addslashes only for legacy verification. Never use loose MD5 comparison.
    // PASSWORD_DEFAULT hashes don't identify whether the old shop pre-hashed the input.
    $legacy = addslashes($password);
    $stored = $row['password'];
    if (preg_match('/\A[0-9a-f]{32}\z/', $stored)) {
        $valid = hash_equals($stored, md5($legacy));
    } elseif (password_get_info($stored)['algo'] !== null) {
        $valid = password_verify(hash('sha512', $legacy), $stored);
        // Direct bcrypt cannot prove any bytes past 72. Don't accept a SHA-512 hex
        // digest or its bcrypt prefix as the customer's password either.
        if (!$valid && !(str_starts_with($stored, '$2') && strlen($legacy) > 72)
            && !preg_match('/\A[0-9a-f]{72}(?:[0-9a-f]{56})?\z/', $legacy)) {
            $valid = password_verify($legacy, $stored);
        }
    } else {
        return null;
    }
    if (!$valid) {
        return null;
    }

    return $enroll(['displayName' => $displayName, 'email' => $row['email'], 'password' => $password]);
}

/**
 * $apiOrigin is the fixed HTTPS origin from server configuration, never request data.
 * Forward the browser Origin after the shop has validated it. The bearer is a short-lived
 * B2C Storefront Client token, not a Symmy key. Requires PHP 8.2+, PDO, mbstring and curl.
 */
function storefrontEnrollment(
    string $apiOrigin,
    #[SensitiveParameter] string $token,
    string $browserOrigin,
    string $migrationKey,
): Closure {
    $origin = '~\Ahttps://[a-zA-Z0-9.-]+(?::[0-9]{1,5})?\z~';
    if (!preg_match($origin, $apiOrigin) || !preg_match($origin, $browserOrigin)
        || !preg_match('/\A[\x21-\x7e]+\z/', $token) || !preg_match('/\A[a-zA-Z0-9_-]{16,160}\z/', $migrationKey)) {
        throw new RuntimeException('Invalid storefront enrollment configuration');
    }
    return static function (#[SensitiveParameter] array $body) use ($apiOrigin, $token, $browserOrigin, $migrationKey): array {
        $request = curl_init($apiOrigin . '/commerce-storefront-api-api/storefront/v1/customer-enrollments');
        $configured = curl_setopt_array($request, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_TIMEOUT => 15,
            CURLOPT_CONNECTTIMEOUT => 3,
            CURLOPT_HTTPHEADER => [
                'Content-Type: application/json',
                'Authorization: Bearer ' . $token,
                'Ontos-Channel: B2C',
                'Origin: ' . $browserOrigin,
                'Idempotency-Key: legacy-shop-' . $migrationKey,
            ],
            CURLOPT_POSTFIELDS => json_encode($body, JSON_THROW_ON_ERROR),
        ]);
        $response = $configured ? curl_exec($request) : false;
        $status = curl_getinfo($request, CURLINFO_RESPONSE_CODE);
        $receipt = is_string($response) ? json_decode($response, true) : null;
        $expected = match ($status) { 201 => 'CREATED', 200 => 'EXISTING', default => null };
        if (!$expected || ($receipt['outcome'] ?? null) !== $expected
            || !is_string($receipt['attemptId'] ?? null)
            || !preg_match('/\A[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\z/i', $receipt['attemptId'])
            || !in_array($receipt['state'] ?? null, [
                'IN_PROGRESS', 'VERIFICATION_REQUIRED', 'COMPLETE', 'RECONCILIATION_REQUIRED', 'TERMINATED',
            ], true)) {
            // A timeout may already have committed. Never log the body or retry with a new key.
            throw new RuntimeException('Portal enrollment unconfirmed (HTTP ' . $status . ')');
        }
        return ['attemptId' => $receipt['attemptId'], 'outcome' => $expected, 'state' => $receipt['state']];
    };
}
