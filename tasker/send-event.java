String event = tasker.getVariable("par1");
String parameter = tasker.getVariable("par2");
if (event == null || !event.matches("[a-z][a-z0-9_-]{0,62}") || parameter == null) {
    throw new IllegalArgumentException("Pass the event name in %par1 and a JSON value in %par2.");
}
org.json.JSONArray values = new org.json.JSONArray("[" + parameter + "]");
if (values.length() != 1 || values.isNull(0)) {
    throw new IllegalArgumentException("Pass a JSON number, boolean or string in %par2.");
}
sendToIoBroker("events", new JSONObject().put("event", event).put("value", values.get(0)));
