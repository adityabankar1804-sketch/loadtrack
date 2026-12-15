import os
import logging
from dotenv import load_dotenv

load_dotenv()

logger = logging.getLogger("loadtrack.sms")


def send_challan_sms(phone_number, message):
    """
    Sends an SMS notification via Twilio SDK or falls back to a simulated console SMS
    when Twilio credentials are absent or fail.
    """
    twilio_sid = os.getenv("TWILIO_SID", "").strip()
    twilio_auth_token = os.getenv("TWILIO_AUTH_TOKEN", "").strip()
    twilio_from = os.getenv("TWILIO_FROM_NUMBER", "").strip()

    has_valid_credentials = bool(
        twilio_sid
        and twilio_auth_token
        and twilio_from
        and not twilio_sid.startswith("ACXXXX")
        and "your_" not in twilio_auth_token
    )

    twilio_error = None
    if has_valid_credentials:
        try:
            from twilio.rest import Client

            client = Client(twilio_sid, twilio_auth_token)
            sent_message = client.messages.create(
                body=message,
                from_=twilio_from,
                to=phone_number,
            )
            logger.info(f"[TWILIO REAL SMS SENT] To: {phone_number}")
            return {
                "sent": True,
                "mode": "real_twilio",
                "sid": sent_message.sid,
                "recipient": phone_number,
                "message": message,
            }
        except Exception as e:
            twilio_error = str(e)
            logger.warning(f"[TWILIO ERROR - FALLING BACK TO SIMULATED SMS] Error: {twilio_error}")

    simulated_log = (
        "\n"
        + "=" * 70
        + f"\n[SIMULATED SMS DISPATCH]\nTO: {phone_number}\nMESSAGE:\n{message}\n"
        + "=" * 70
    )
    print(simulated_log)
    logger.info(f"[SIMULATED SMS] Sent to {phone_number}")

    result = {
        "sent": True,
        "mode": "simulated",
        "recipient": phone_number,
        "message": message,
    }
    if twilio_error:
        result["fallback"] = True
        result["twilio_error"] = twilio_error
    return result
