"""
GDPR Compliance Webhook Handlers
Handles mandatory GDPR webhooks for Shopify public apps:
- customers/data_request: Customer requests their data
- customers/redact: Customer requests data deletion
- shop/redact: Shop owner uninstalls app, requests data deletion
"""

import json
import hmac
import hashlib
import base64
import os
import re
import time
import boto3
from datetime import datetime, timezone

ssm_client = boto3.client('ssm', region_name=os.environ.get('AWS_REGION', 'eu-central-1'))


PREFIX = os.environ.get('PARAMETER_STORE_PREFIX', '/shopify/duxly-connection')

# Shopify sends the permanent myshopify domain; anything else never reaches an SSM path.
SHOP_DOMAIN_RE = re.compile(r'^[a-z0-9][a-z0-9-]*\.myshopify\.com$')

_apps_cache = {'apps': None, 'at': 0.0}
_APPS_TTL_SECONDS = 300


def load_app_secrets() -> dict:
    """Map appId -> client secret for every app under {PREFIX}/apps/ (cached 5 min)."""
    now = time.time()
    if _apps_cache['apps'] is not None and now - _apps_cache['at'] < _APPS_TTL_SECONDS:
        return _apps_cache['apps']

    apps = {}
    paginator = ssm_client.get_paginator('get_parameters_by_path')
    for page in paginator.paginate(Path=f'{PREFIX}/apps/', Recursive=True, WithDecryption=True):
        for param in page.get('Parameters', []):
            parts = param['Name'][len(f'{PREFIX}/apps/'):].split('/')
            if len(parts) >= 2 and parts[1] == 'client-secret':
                apps[parts[0]] = param['Value']

    _apps_cache['apps'] = apps
    _apps_cache['at'] = now
    return apps


def verify_webhook_hmac(body: bytes, hmac_header: str, secret: str) -> bool:
    """True when hmac_header is the base64 HMAC-SHA256 of the raw body under secret."""
    if not secret or not hmac_header:
        return False
    computed = base64.b64encode(hmac.new(secret.encode('utf-8'), body, hashlib.sha256).digest()).decode('ascii')
    return hmac.compare_digest(computed, hmac_header)


def find_signing_app(body: bytes, hmac_header: str, apps: dict):
    """The appId whose client secret signed this body, or None."""
    for app_id, secret in apps.items():
        if verify_webhook_hmac(body, hmac_header, secret):
            return app_id
    return None


def raw_body(event) -> bytes:
    body = event.get('body') or ''
    if event.get('isBase64Encoded'):
        return base64.b64decode(body)
    return body.encode('utf-8')


def delete_shop_data(app_id: str, shop: str) -> dict:
    """Delete every parameter under {PREFIX}/shops/{app_id}/{shop}/ (exact path, one app)."""
    names = []
    paginator = ssm_client.get_paginator('get_parameters_by_path')
    for page in paginator.paginate(Path=f'{PREFIX}/shops/{app_id}/{shop}', Recursive=True):
        names.extend(p['Name'] for p in page.get('Parameters', []))

    for name in names:
        try:
            ssm_client.delete_parameter(Name=name)
        except ssm_client.exceptions.ParameterNotFound:
            pass
        print(f"Deleted parameter: {name}")

    return {
        'shop': shop,
        'app': app_id,
        'deleted_parameters': names,
        'deleted_at': datetime.now(timezone.utc).isoformat()
    }


def handler(event, context):
    """
    Handle GDPR webhook requests from Shopify.
    Routes to appropriate handler based on the webhook topic.
    """
    try:
        # Get the webhook topic from headers
        headers = event.get('headers', {})
        # Normalize header keys to lowercase
        headers_lower = {k.lower(): v for k, v in headers.items()}

        webhook_topic = headers_lower.get('x-shopify-topic', '')
        hmac_header = headers_lower.get('x-shopify-hmac-sha256', '')
        shop_domain = headers_lower.get('x-shopify-shop-domain', '')

        body = raw_body(event)

        # Verify the signature against every app's secret; the match tells us the app.
        app_id = find_signing_app(body, hmac_header, load_app_secrets())
        if not app_id:
            print(f"Invalid HMAC signature for webhook from {shop_domain}")
            return {
                'statusCode': 401,
                'body': json.dumps({'error': 'Invalid signature'})
            }

        # Parse the webhook payload
        payload = json.loads(body) if body else {}

        # No payload logging: customers/* payloads carry customer personal data.
        print(f"Received GDPR webhook: {webhook_topic} from {shop_domain} (app {app_id})")

        # Route to appropriate handler
        if webhook_topic == 'customers/data_request':
            return handle_customer_data_request(payload, shop_domain)
        elif webhook_topic == 'customers/redact':
            return handle_customer_redact(payload, shop_domain)
        elif webhook_topic == 'shop/redact':
            return handle_shop_redact(app_id, shop_domain)
        else:
            print(f"Unknown webhook topic: {webhook_topic}")
            return {
                'statusCode': 400,
                'body': json.dumps({'error': f'Unknown topic: {webhook_topic}'})
            }

    except Exception as e:
        print(f"GDPR webhook error: {e}")
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Internal server error'})
        }


def handle_customer_data_request(payload: dict, shop_domain: str) -> dict:
    """
    Handle customers/data_request webhook.
    Called when a customer requests their data from a store.

    This app only stores shop-level credentials, not customer data,
    so we respond with an empty data payload.
    """
    shop_id = payload.get('shop_id')
    shop_domain_from_payload = payload.get('shop_domain')
    customer = payload.get('customer', {})
    customer_id = customer.get('id')
    customer_email = customer.get('email')

    print(f"Customer data request - Shop: {shop_domain_from_payload}, Customer ID: {customer_id}")

    # This app does not store customer-specific data
    # Only shop-level access tokens are stored
    response_data = {
        'shop_id': shop_id,
        'shop_domain': shop_domain_from_payload,
        'customer_id': customer_id,
        'data_stored': [],
        'message': 'This app does not store customer-specific data. Only shop-level access tokens are stored for API access.'
    }

    return {
        'statusCode': 200,
        'headers': {'Content-Type': 'application/json'},
        'body': json.dumps(response_data)
    }


def handle_customer_redact(payload: dict, shop_domain: str) -> dict:
    """
    Handle customers/redact webhook.
    Called when a customer requests to be forgotten.

    This app only stores shop-level credentials, not customer data,
    so no action is needed.
    """
    shop_id = payload.get('shop_id')
    shop_domain_from_payload = payload.get('shop_domain')
    customer = payload.get('customer', {})
    customer_id = customer.get('id')

    print(f"Customer redact request - Shop: {shop_domain_from_payload}, Customer ID: {customer_id}")

    # No customer data to delete - this app only stores shop credentials
    response_data = {
        'shop_id': shop_id,
        'shop_domain': shop_domain_from_payload,
        'customer_id': customer_id,
        'action_taken': 'none_required',
        'message': 'This app does not store customer-specific data. No deletion required.'
    }

    return {
        'statusCode': 200,
        'headers': {'Content-Type': 'application/json'},
        'body': json.dumps(response_data)
    }


def handle_shop_redact(app_id: str, shop_domain: str) -> dict:
    """
    Handle shop/redact webhook.
    Sent 48 hours after a shop uninstalls the app: delete everything this app
    stored for this shop. Shop comes from the signed header, app from the secret
    that verified it.
    """
    print(f"Shop redact request - Shop: {shop_domain}, App: {app_id}")

    if not SHOP_DOMAIN_RE.match(shop_domain or ''):
        print(f"Signed shop/redact with unexpected shop domain, nothing deleted: {shop_domain}")
        return {
            'statusCode': 200,
            'headers': {'Content-Type': 'application/json'},
            'body': json.dumps({'action_taken': 'none', 'shop_domain': shop_domain})
        }

    try:
        deletion_result = delete_shop_data(app_id, shop_domain)
        return {
            'statusCode': 200,
            'headers': {'Content-Type': 'application/json'},
            'body': json.dumps({
                'shop_domain': shop_domain,
                'action_taken': 'data_deleted',
                'deleted': len(deletion_result['deleted_parameters']),
                'message': 'All shop data has been deleted from our systems.'
            })
        }

    except Exception as e:
        print(f"Error processing shop redact: {e}")
        return {
            'statusCode': 500,
            'headers': {'Content-Type': 'application/json'},
            'body': json.dumps({'error': 'Failed to delete shop data'})
        }
