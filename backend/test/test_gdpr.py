"""Run: cd backend && python3 -m unittest discover -s test -p 'test_*.py'"""
import base64
import hashlib
import hmac
import json
import os
import sys
import types
import unittest
from unittest import mock

# gdpr.py builds a boto3 client at import; give it a stub so no AWS is needed.
fake_boto3 = types.ModuleType('boto3')
fake_boto3.client = lambda *a, **k: mock.MagicMock()
sys.modules.setdefault('boto3', fake_boto3)
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'functions'))
import gdpr  # noqa: E402

APPS = {'app-a': 'secret-a', 'app-b': 'secret-b'}
BODY = json.dumps({'shop_id': 1, 'shop_domain': 'shop1.myshopify.com'})


def sign(body, secret):
    return base64.b64encode(hmac.new(secret.encode(), body.encode(), hashlib.sha256).digest()).decode()


def event(hmac_header, topic='shop/redact', shop='shop1.myshopify.com', body=BODY):
    return {'headers': {'X-Shopify-Topic': topic, 'X-Shopify-Hmac-Sha256': hmac_header,
                        'X-Shopify-Shop-Domain': shop}, 'body': body}


class GdprTest(unittest.TestCase):
    def setUp(self):
        self.load = mock.patch.object(gdpr, 'load_app_secrets', return_value=APPS).start()
        self.delete = mock.patch.object(gdpr, 'delete_shop_data',
                                        return_value={'deleted_parameters': ['p']}).start()
        self.addCleanup(mock.patch.stopall)

    def test_unsigned_or_wrongly_signed_is_401_and_deletes_nothing(self):
        for h in ['', 'garbage', sign(BODY, ''), sign(BODY, 'other')]:
            self.assertEqual(gdpr.handler(event(h), None)['statusCode'], 401, h)
        self.delete.assert_not_called()

    def test_signed_shop_redact_deletes_only_signing_app_and_shop(self):
        res = gdpr.handler(event(sign(BODY, 'secret-b')), None)
        self.assertEqual(res['statusCode'], 200)
        self.delete.assert_called_once_with('app-b', 'shop1.myshopify.com')

    def test_signed_shop_redact_with_bad_shop_deletes_nothing(self):
        for shop in ['shop1', 'x/../apps', 'evil.com']:
            res = gdpr.handler(event(sign(BODY, 'secret-a'), shop=shop), None)
            self.assertEqual(res['statusCode'], 200, shop)
        self.delete.assert_not_called()

    def test_signed_customer_topics_answer_200(self):
        for topic in ['customers/data_request', 'customers/redact']:
            self.assertEqual(gdpr.handler(event(sign(BODY, 'secret-a'), topic=topic), None)['statusCode'], 200)
        self.delete.assert_not_called()

    def test_base64_body(self):
        e = event(sign(BODY, 'secret-a'))
        e['body'] = base64.b64encode(BODY.encode()).decode()
        e['isBase64Encoded'] = True
        self.assertEqual(gdpr.handler(e, None)['statusCode'], 200)


if __name__ == '__main__':
    unittest.main()
