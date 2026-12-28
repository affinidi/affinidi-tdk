import json
import time
from datetime import datetime
from .auth import get_client_configuration
from .utils import generate_random_string
from affinidi_tdk_wallets_client import WalletApi, ApiClient, CreateWalletInput, CreateWalletV2Input, Configuration
from affinidi_tdk_wallets_client.exceptions import NotFoundException as WalletNotFoundException
from affinidi_tdk_credential_issuance_client import ConfigurationApi, Configuration as CISConfig, ApiClient as CISApiClient

# A project holds at most 10 wallets, and suites run against it at the same time.
WALLETS_LIMIT = 10
STALE_WALLET_SECONDS = 30 * 60
SLOT_WAIT_SECONDS = 60
SLOT_POLL_SECONDS = 10

def create_wallet(did_web=False):
    check_wallets_limit_exceeded()
    config = get_client_configuration(Configuration)
    with ApiClient(config) as api_client:
        api_instance = WalletApi(api_client)

        if did_web:
            random_name = generate_random_string()
            create_wallet_input = CreateWalletInput(did_method="web", did_web_url=f"{random_name}.com")
        else:
            create_wallet_input = CreateWalletInput(did_method="key")

        response = api_instance.create_wallet(create_wallet_input=create_wallet_input)
        return json.loads(response.json())['wallet']

def create_wallet_v2(did_method="key"):
    """Create a v2 wallet using the new API.
    
    Args:
        did_method: Either "key", "web", or "peer0". Defaults to "key".
    """
    check_wallets_limit_exceeded()
    config = get_client_configuration(Configuration)
    with ApiClient(config) as api_client:
        api_instance = WalletApi(api_client)

        if did_method == "web":
            random_name = generate_random_string()
            create_wallet_input = CreateWalletV2Input(
                did_method="web", 
                did_web_url=f"https://{random_name}.com"
            )
        elif did_method == "peer0":
            create_wallet_input = CreateWalletV2Input(did_method="peer:0")
        else:
            create_wallet_input = CreateWalletV2Input(did_method="key")

        response = api_instance.create_wallet_v2(create_wallet_v2_input=create_wallet_input)
        return json.loads(response.json())['wallet']

def delete_wallet(wallet_id):
    config = get_client_configuration(Configuration)
    with ApiClient(config) as api_client:
        api_instance = WalletApi(api_client)
        api_instance.delete_wallet(wallet_id=wallet_id)

def get_wallet_by_id(wallet_id):
    """Get wallet by ID, raises NotFoundException if not found."""
    config = get_client_configuration(Configuration)
    with ApiClient(config) as api_client:
        api_instance = WalletApi(api_client)
        response = api_instance.get_wallet(wallet_id=wallet_id)
        return json.loads(response.json())

def ensure_config_wallet_exists(config_id):
    """Ensure the wallet referenced by the config exists, create if missing."""
    cis_config = get_client_configuration(CISConfig)
    with CISApiClient(cis_config) as cis_client:
        config_api = ConfigurationApi(cis_client)
        config_response = config_api.get_issuance_config_by_id(config_id)
        config_data = json.loads(config_response.json())

        issuer_wallet_id = config_data.get('issuer_wallet_id')
        if issuer_wallet_id:
            try:
                get_wallet_by_id(issuer_wallet_id)
            except WalletNotFoundException:
                new_wallet = create_wallet()
                update_input = {"issuer_wallet_id": new_wallet["id"]}
                config_api.update_issuance_config_by_id(config_id, update_input)

def _created(wallet):
    """Creation time as a timestamp; a wallet without one counts as new."""
    try:
        return datetime.fromisoformat(wallet['created_at'].replace('Z', '+00:00')).timestamp()
    except (KeyError, AttributeError, ValueError):
        return time.time()

def _issuance_config_wallet_id():
    try:
        cis_config = get_client_configuration(CISConfig)
        with CISApiClient(cis_config) as cis_client:
            config_data = json.loads(ConfigurationApi(cis_client).get_issuance_config_list().json())
            if config_data.get('configurations'):
                return config_data['configurations'][0].get('issuer_wallet_id')
    except Exception:
        pass  # Proceed without protection if config unavailable
    return None

def check_wallets_limit_exceeded():
    """Free a wallet slot without deleting wallets a concurrent run may be using.

    Deletes wallets older than STALE_WALLET_SECONDS. If the project is still full, waits for a
    slot, then deletes the oldest wallet. The issuance configuration's wallet is never deleted.
    """
    protected_wallet_id = _issuance_config_wallet_id()
    deadline = time.time() + SLOT_WAIT_SECONDS
    config = get_client_configuration(Configuration)
    with ApiClient(config) as api_client:
        api_instance = WalletApi(api_client)
        while True:
            wallets = json.loads(api_instance.list_wallets().json())['wallets']
            by_age = sorted((w for w in wallets if w['id'] != protected_wallet_id), key=_created)
            doomed = [w for w in by_age if time.time() - _created(w) > STALE_WALLET_SECONDS]
            if not doomed and len(wallets) >= WALLETS_LIMIT and time.time() >= deadline:
                doomed = by_age[:1]

            print(f"Wallets in project: {len(wallets)}, deleting: {len(doomed)}")
            for wallet in doomed:
                try:
                    delete_wallet(wallet['id'])
                except WalletNotFoundException:
                    pass  # a concurrent run deleted it first

            if len(wallets) - len(doomed) < WALLETS_LIMIT:
                return
            time.sleep(SLOT_POLL_SECONDS)
