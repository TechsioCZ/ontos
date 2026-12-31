<?php
declare(strict_types=1);

namespace Ontos\LegacyShop;

use PDO;
use RuntimeException;

require_once __DIR__ . '/PortalEnrollment.php';

function check(bool $ok, string $test): void {
    if (!$ok) {
        throw new RuntimeException($test);
    }
}

$db = new PDO('sqlite::memory:');
$db->exec('CREATE TABLE customer (id INTEGER PRIMARY KEY, email TEXT, password TEXT, deleted INTEGER)');
$save = $db->prepare('REPLACE INTO customer VALUES (1, ?, ?, 0)');
$email = 'customer@example.test';
$raw = " Žluťoučký'\\\" 🐈 ";
$legacy = addslashes($raw);
$bcrypt = static fn(string $text) => password_hash($text, PASSWORD_BCRYPT, ['cost' => 4]);
$sent = [];
$enroll = static function (array $body) use (&$sent): array {
    $sent[] = $body;
    return ['state' => 'VERIFICATION_REQUIRED'];
};
$start = static fn(string $input, int $id = 1) => startPortalEnrollment($db, $id, 'Jana', $input, $enroll);
foreach ([$bcrypt(hash('sha512', $legacy)), $bcrypt($legacy), md5($legacy)] as $hash) {
    $save->execute([$email, $hash]);
    check($start($raw)['state'] === 'VERIFICATION_REQUIRED', 'verified enrollment');
    check(array_pop($sent) === ['displayName' => 'Jana', 'email' => $email, 'password' => $raw], 'unaltered password only');
    check($start($raw . '!') === null && $start($raw, 2) === null, 'wrong password or account');
}
$db->exec("INSERT INTO customer VALUES (2, 'CUSTOMER@example.test ', NULL, 0)");
check($start($raw) === null, 'shared address');
$db->exec('UPDATE customer SET deleted = 1');
check($start($raw) === null, 'deleted customer');
foreach ([null, '', 'not-a-hash', $raw] as $hash) {
    $save->execute([$email, $hash]);
    check($start($raw) === null, 'unrecognized credential');
}
foreach (['', 'short', str_repeat('a', 129), str_repeat('🐈', 65), $raw . "\0", $raw . "\xff"] as $invalid) {
    $save->execute([$email, md5(addslashes($invalid))]);
    check($start($invalid) === null, 'unsupported password');
}
$save->execute([$email, $bcrypt(hash('sha512', $legacy))]);
check($start(substr(hash('sha512', $legacy), 0, 72)) === null, 'digest is not a password');
$long = str_repeat('x', 80);
$save->execute([$email, $bcrypt($long)]);
check($start($long . '!') === null, 'ambiguous direct bcrypt input');
$save->execute([$email, $bcrypt(hash('sha512', $long))]);
check($start($long)['state'] === 'VERIFICATION_REQUIRED' && count($sent) === 1, 'long prehashed input');
foreach (['http://shop.test', 'https://shop.test@other.test', "https://shop.test\r\nX: bad"] as $origin) {
    try {
        storefrontEnrollment($origin, 'fixture', 'https://shop.test', 'fixture-123456789');
    } catch (RuntimeException) {
        continue;
    }
    throw new RuntimeException('unsafe destination');
}
// Exercise cURL's real option handling, but never perform network I/O in this test.
function curl_exec($request): string|false {
    global $reply;
    check(\curl_getinfo($request, CURLINFO_EFFECTIVE_URL) ===
        'https://api.test/commerce-storefront-api-api/storefront/v1/customer-enrollments', 'fixed enrollment path');
    return $reply;
}
function curl_getinfo($request, $key): int {
    global $status;
    check($key === CURLINFO_RESPONSE_CODE, 'check HTTP status');
    return $status;
}
$send = storefrontEnrollment('https://api.test', 'fixture', 'https://shop.test', 'fixture-123456789');
$body = ['displayName' => 'Jana', 'email' => $email, 'password' => $raw];
$attempt = '7c955a2a-9567-4363-a85b-70ca21822bcc';
foreach ([201 => 'CREATED', 200 => 'EXISTING'] as $status => $outcome) {
    $expected = ['attemptId' => $attempt, 'outcome' => $outcome, 'state' => 'VERIFICATION_REQUIRED'];
    $reply = json_encode($expected + ['extra' => 'not for storage'], JSON_THROW_ON_ERROR);
    check($send($body) === $expected, 'only a safe receipt leaves enrollment');
}
foreach ([[0, false], [503, $reply], [201, $reply], [200, '{}'], [200, $raw]] as [$status, $reply]) {
    try {
        $send($body);
    } catch (RuntimeException $error) {
        check($error->getMessage() === "Portal enrollment unconfirmed (HTTP $status)", 'no response leakage');
        continue;
    }
    throw new RuntimeException('accepted an unconfirmed enrollment');
}
echo "Legacy shop enrollment checks passed\n";
