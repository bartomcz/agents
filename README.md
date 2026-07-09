A simple setup to test end to end inbound call using SIP trunk and OpenAI gtp-realtime with WebRTC.

Requirements:
- OpenAI API key with access to GPT realtime 2 model
- SIP server with a landline number available

Flow:
- Asterisk connects to your SIP and manage the phone inbound calls
- Asterisk routes inbound calls directly to OpenAI SIP
- OpenAI sends webhook to our app about incoming call
- Our app validates the webhook and send request to OpenAI API to accept the call
- Now you can talk to your voice agent
