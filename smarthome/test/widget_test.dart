import 'package:firebase_core/firebase_core.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:smarthome/firebase_options.dart';
import 'package:smarthome/main.dart';
import 'package:smarthome/services/auth_service.dart';

void main() {
  testWidgets('app starts on login screen', (tester) async {
    TestWidgetsFlutterBinding.ensureInitialized();
    await Firebase.initializeApp(options: DefaultFirebaseOptions.currentPlatform);
    await tester.pumpWidget(SmartHomeApp(authService: AuthService()));
    expect(find.text('Smart Home'), findsOneWidget);
  });
}
