import org.json.*;
import java.util.*;

final class Wire {
    static void fields(JSONObject value, String... allowed) {
        Set<String> set = new HashSet<>(Arrays.asList(allowed));
        Iterator<String> keys = value.keys();
        while (keys.hasNext()) if (!set.contains(keys.next())) throw new IllegalArgumentException("Unknown field");
    }
    static String string(JSONObject value, String key) throws Exception {
        Object raw = value.get(key);
        if (!(raw instanceof String)) throw new IllegalArgumentException(key + " must be a string");
        return (String)raw;
    }
    static String number(JSONObject value) throws Exception {
        String number = string(value, "number");
        if (!number.matches("\\+?[0-9]{3,20}")) throw new IllegalArgumentException("Invalid telephone number");
        return number;
    }
    static String body(JSONObject value) throws Exception {
        String body = string(value, "body");
        if (body.length() == 0 || body.length() > 2000 || body.trim().isEmpty()) throw new IllegalArgumentException("SMS body must contain 1–2000 UTF-16 units");
        for (int i=0; i<body.length(); i++) {
            char c=body.charAt(i);
            if ((c<32 && c!='\n' && c!='\r' && c!='\t') || (c>=127 && c<=159)) throw new IllegalArgumentException("Unsupported control character");
            if (Character.isHighSurrogate(c)) { if (++i>=body.length() || !Character.isLowSurrogate(body.charAt(i))) throw new IllegalArgumentException("Invalid Unicode"); }
            else if (Character.isLowSurrogate(c)) throw new IllegalArgumentException("Invalid Unicode");
        }
        return body;
    }
    static long integer(JSONObject value, String key, long fallback, long min, long max) throws Exception {
        if (!value.has(key)) return fallback;
        Object raw = value.get(key);
        if (!(raw instanceof Integer || raw instanceof Long) || ((Number)raw).longValue()<min || ((Number)raw).longValue()>max) throw new IllegalArgumentException("Invalid " + key);
        return ((Number)raw).longValue();
    }
    static double decimal(JSONObject value, String key) throws Exception {
        Object raw = value.get(key);
        if (!(raw instanceof Number)) throw new IllegalArgumentException(key + " must be a number");
        double result = ((Number) raw).doubleValue();
        if (!Double.isFinite(result)) throw new IllegalArgumentException("Invalid " + key);
        return result;
    }
}
