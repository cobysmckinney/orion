// Made-up memories of the kind Gizmo saves, for measuring how often the
// conflict check (src/memory-conflicts.js) warns about two facts that agree.
// TUNING was used while writing the rules. HELD_OUT was written before the
// rules and never used to change them: its numbers are the honest ones. The
// same author wrote all of them, so expect real notes to do somewhat worse.
// One memory per line: name | type | project/app (or -) | description | details
// `conflicts` lists the pairs a person would call contradictory.
const parse = text => text.trim().split("\n").map(line => {
  const [name, type, scope, description, content] = line.split(" | ");
  const [project, application] = scope === "-" ? [] : scope.split("/");
  return { name, type, description, content, status: "active", provenance: "user-explicit",
    ...(project && { project }), ...(application && { application }) };
});

export const TUNING = { memories: parse(`
scan-server | fact | - | The compliance scanner runs on SCAN01 | The compliance scanner runs on SCAN01.
compliance-scanner-host | fact | - | The compliance scanner runs on SCAN02 | The compliance scanner runs on SCAN02.
harbor-printer-1 | fact | - | Harbor office printer PRN01 takes violet toner | PRN01 is by the front desk at Harbor. It takes violet toner, part TN-410.
harbor-printer-2 | fact | - | Harbor office printer PRN02 takes black toner | PRN02 is on the second floor at Harbor. It takes black toner, part TN-227.
harbor-printer-3 | fact | - | Harbor plotter PLT01 is in the drawing room | The plotter needs 36 inch paper rolls.
mill-printer | fact | - | Mill Road office printer is PRN07 | PRN07 is next to the kitchen.
backup-sql | fact | - | SQL backups run nightly at 02:00 | SQL backups run nightly at 02:00. Retention is 30 days. They go to NAS01.
backup-files | fact | - | File server backups run nightly at 04:00 | File server backups run nightly at 04:00. Retention is 14 days. They go to NAS02.
backup-mail | fact | - | Mail archive keeps seven years | Retention is 7 years because of the audit. Exports go to the records team.
sql-backup-time | fact | - | SQL backups start at 03:30 | The nightly SQL backups run at 03:30 since the storage move.
dc-primary | fact | - | Primary domain controller is DC01 | DC01 holds the FSMO roles.
dc-secondary | fact | - | Secondary domain controller is DC02 | DC02 is at the Mill Road site.
dhcp-server | fact | - | DHCP runs on DC02 | Scope for staff is 10.20.0.0/22.
dns-forwarders | fact | - | DNS forwarders are 9.9.9.9 and 1.1.1.1 | Set on both domain controllers.
vpn-gateway | fact | - | VPN gateway address is vpn.harbor.example | Staff sign in with their work account.
vpn-contractors | fact | - | Contractors use the VPN profile Harbor-Ext | They get access to the ticket system only.
wifi-guest | fact | - | Guest wifi network is Harbor-Guest | The password changes every Monday and is printed at reception.
wifi-staff | fact | - | Staff wifi network is Harbor-Staff | Uses certificates, no password.
ticket-system | reference | - | Tickets are in Helpdesk at https://help.harbor.example | Use the category Hardware for printers.
asset-list | reference | - | Asset list is the Assets sheet on SharePoint | Update it after every laptop handover.
laptop-model | fact | - | Standard laptop is the Latitude 5450 | Order with 32 GB of memory.
laptop-lifetime | fact | - | Laptops are replaced after 4 years | Older ones go to the training room.
monitor-model | fact | - | Standard monitor is the P2723 | Two per desk.
patch-window-servers | fact | - | Server patch window is Sunday 01:00 to 05:00 | Reboots are allowed only in that window.
patch-window-clients | fact | - | Client patch window is Wednesday evening | Users can postpone twice.
patch-window-new | fact | - | Server patch window is Saturday 22:00 | Moved so Sunday jobs are not hit.
change-board | fact | - | Change board meets Thursday at 10:00 | Send changes by Tuesday noon.
change-freeze | fact | - | Change freeze starts on December 15 | No changes until January 5.
wsus-server | fact | - | WSUS runs on UPD01 | Approvals are done by the client team.
av-console | fact | - | Antivirus console is at https://av.harbor.example | Read-only access for helpdesk.
sccm-site | fact | - | SCCM site code is HRB | The site server is CM01.
cm-version | fact | - | SCCM is on version 2503 | Upgrade planned with the next maintenance.
exchange-version | fact | - | Exchange server version is 15.2.1544 | Hybrid mode, two mailboxes left on premises.
node-version | fact | - | The intranet needs Node 22 | The build breaks on newer versions.
python-version | fact | - | Report scripts need Python 3.12 | Installed through the software center.
cert-expiry | fact | - | The intranet certificate expires on 2027-03-01 | Renew through the internal CA two weeks before.
cert-vpn | fact | - | The VPN certificate expires on 2027-08-15 | Bought from the reseller.
license-cad | fact | - | We have 12 CAD licenses | License server is LIC01.
license-cad-new | fact | - | We have 15 CAD licenses | Three were added in the autumn.
license-office | fact | - | We have 240 Office licenses | E3 for everyone, 12 are spare.
manager | user | - | Manager is Maya Chen | Maya prefers a short weekly summary.
backup-contact | user | - | Backup contact for servers is Omar Diaz | Extension 4417.
security-contact | user | - | Security contact is Lena Ortiz | Call her for phishing reports.
hr-contact | user | - | HR contact is Priya Nair | Handles onboarding.
network-lead | user | - | Omar Diaz is the network lead | He approves firewall changes.
network-lead-2 | user | - | Sofia Berg is the network lead | She approves firewall changes since the spring.
team-members | user | - | The team includes Maya, Omar and Lena | Three people, all at Harbor.
job-title | user | - | Works as a systems administrator | Looks after servers and clients.
home-city | user | - | Lives in Rotterdam | Takes the train to the office.
short-replies | preference | - | Prefers short replies | Keep answers under ten lines.
detailed-replies | preference | - | Prefers detailed replies | Explain every step.
morning-meetings | preference | - | Prefers morning meetings | Not before 09:00.
dark-mode | preference | - | Prefers dark mode in every app | Light themes cause headaches.
metric | preference | - | Prefers metric units | Celsius and kilometres.
date-format | preference | - | Prefers ISO dates | Such as 2026-03-12.
table-output | preference | - | Prefers tables for comparisons | Lists are fine for steps.
powershell-style | preference | - | Prefers PowerShell over batch files | Use full cmdlet names.
no-emoji | preference | - | Does not want emoji in replies | Plain text only.
language | preference | - | Writes to customers in Dutch | Internal notes are in English.
file-names | preference | - | Prefers file names with dashes | No spaces.
approve-first | preference | - | Wants to see commands before they run | Applies to servers.
invoice-prefix | project | north-star | Invoice prefix is NS | Numbers start at 1000.
invoice-prefix-lake | project | lakeside | Invoice prefix is LK | Numbers start at 5000.
north-host | project | north-star | The staging server is WEB11 | Deploys go out on Friday.
lake-host | project | lakeside | The staging server is WEB21 | Deploys go out on Monday.
north-prod | project | north-star | The production server is WEB12 | Ask before a restart.
north-db | project | north-star | The database runs on SQL05 | Compatibility level is 160.
north-db-2 | project | north-star | The database runs on SQL09 | Moved in the autumn.
north-owner | project | north-star | Product owner is Ines Vos | She signs off releases.
north-branch | project | north-star | Default branch is main | Pull requests need one review.
north-release | project | north-star | Releases go out every second Tuesday | Notes are due the day before.
north-tests | project | north-star | Tests take about 12 minutes | Run them before a push.
ledger-export | fact | /ledger | Ledger exports CSV with semicolons | Decimal commas.
ledger-login | fact | /ledger | Ledger signs out after 15 minutes | Save often.
outlook-signature | preference | /outlook | Outlook signature is two lines | Name and phone number.
outlook-archive | fact | /outlook | Outlook archives mail after 12 months | Set by policy.
meeting-standup | fact | - | Standup is at 09:15 | Fifteen minutes, camera optional.
meeting-review | fact | - | Weekly review is on Friday at 14:00 | Bring open tickets.
meeting-one-on-one | fact | - | One-on-one with Maya is every other Wednesday | Agenda in the shared note.
parking | fact | - | Parking spot is 14 at Harbor | Visitors use spots 1 to 4.
door-code | fact | - | The server room needs a badge | Ask reception for a temporary badge.
server-room | fact | - | The server room is on floor 3 | Next to the lift.
ups-battery | fact | - | UPS batteries were replaced in 2025 | Next replacement in 2029.
san-model | fact | - | Storage array is a PowerVault ME5 | Support ends in 2030.
nas-share | reference | - | Team share is on NAS01 | Folder names use the year first.
scripts-repo | reference | - | Admin scripts live in the ops-scripts repo | Main is protected.
password-manager | reference | - | Shared passwords are in 1Password | The vault is called Infra.
monitoring | reference | - | Monitoring is at https://mon.harbor.example | Alerts go to the on-call phone.
on-call | fact | - | On-call week starts on Monday | Swap in the calendar.
on-call-phone | fact | - | The on-call phone is extension 4400 | Forwarded after hours.
rdp-allowed | fact | - | RDP is allowed from the jump host | Never from the internet.
rdp-blocked | fact | - | RDP is not allowed from the jump host | Use the admin center instead.
usb-blocked | fact | - | USB storage is blocked on laptops | Exceptions through security.
bitlocker | fact | - | BitLocker keys are stored in Entra | Older ones are in Active Directory.
admin-accounts | fact | - | Admin accounts start with adm- | Never used for mail.
service-accounts | fact | - | Service accounts start with svc- | Owned by the server team.
group-policy | fact | - | Group policy names start with HRB | Followed by the target.
naming-servers | fact | - | Server names end in two digits | The prefix is the role.
timezone | user | - | Works in the Europe/Amsterdam time zone | Winter and summer time apply.
lunch | preference | - | No meetings between 12:00 and 13:00 | Lunch with the team.
backup-restore-test | fact | - | Restore tests happen every quarter | Results go in the audit folder.
retention-logs | fact | - | Firewall logs are kept for 90 days | Longer ones are in the SIEM.
retention-events | fact | - | Event logs are kept for 30 days | Domain controllers keep 60 days.
mail-limit | fact | - | Mail attachments are limited to 25 MB | Use the share for larger files.
mail-quota | fact | - | Mailboxes are limited to 100 GB | Archive after that.
new-starter | reference | - | New starters need a laptop, badge and account | HR sends a form.
leaver | reference | - | Leavers lose access the same day | The manager returns the laptop.
`), conflicts: [
  ["scan-server", "compliance-scanner-host"], ["backup-sql", "sql-backup-time"], ["patch-window-servers", "patch-window-new"],
  ["license-cad", "license-cad-new"], ["network-lead", "network-lead-2"], ["short-replies", "detailed-replies"],
  ["north-db", "north-db-2"], ["rdp-allowed", "rdp-blocked"],
] };

export const HELD_OUT = { memories: parse(`
clinic-main | fact | - | The main clinic is on Birch Street | Opens at 08:00 on weekdays.
clinic-east | fact | - | The east clinic is on Harbor Lane | Opens at 09:00 and closes at noon on Friday.
scheduler-app | reference | - | Appointments are booked in Calendly | Follow-ups are 20 minutes.
intake-form | reference | - | The intake form is on the shared drive | Version 4 is the current one.
fax-number | fact | - | The fax number is 555-0142 | Referrals still arrive by fax.
fax-number-new | fact | - | The fax number is 555-0177 | Changed with the new phone system.
phone-system | fact | - | The phone system is a Yealink T46 | Voicemail goes to mail.
billing-day | fact | - | Billing runs on the first Monday of the month | Reports are due two days later.
billing-software | reference | - | Billing is done in Kareo | Claims are sent every evening.
billing-contact | user | - | Billing contact is Tom Reyes | He works mornings.
billing-contact-2 | user | - | Billing contact is Ana Flores | She took over from Tom.
insurance-aetna | fact | - | Aetna claims take 14 days | Resend after 30 days.
insurance-cigna | fact | - | Cigna claims take 21 days | Call the provider line first.
ehr-server | fact | - | The records server is EHR01 | Restart only after 20:00.
ehr-backup | fact | - | The records backup goes to EHR02 | Checked every morning.
imaging-server | fact | - | The imaging server is PACS01 | Disk fills up quickly.
imaging-server-moved | fact | - | The imaging server is PACS03 | Moved during the winter.
xray-pc | fact | - | The X-ray computer still runs Windows 10 | The vendor has no newer driver.
front-desk-pc | fact | - | The front desk computers run Windows 11 | Two of them, both with label printers.
label-printer | fact | - | Label printers are Zebra ZD421 | Labels are 2 by 1 inch.
report-printer | fact | - | The report printer is on 192.168.1.40 | Uses the generic driver.
camera-system | fact | - | The camera system is on 192.168.1.60 | Keeps 14 days of video.
router | fact | - | The router address is 192.168.1.1 | Managed by the provider.
router-new | fact | - | The router address is 192.168.1.254 | Since the provider swapped it.
internet-provider | fact | - | Internet provider is Ziply | The contract ends in June 2027.
internet-speed | fact | - | Internet speed is 500 Mbps | Upload is the same.
backup-line | fact | - | The backup internet line is a 5G modem | Test it every month.
alarm-company | fact | - | The alarm company is Guardian | The account name is Birch Clinic.
cleaning | fact | - | Cleaners come on Tuesday and Friday | They have their own key.
supplies | fact | - | Supplies are ordered on Wednesday | The limit is 400 dollars without approval.
supplies-limit | fact | - | Supply orders over 400 dollars need approval | Dr. Shah approves them.
doctor-shah | user | - | Dr. Shah is the clinic owner | She reads mail in the evening.
doctor-lund | user | - | Dr. Lund works on Monday and Thursday | Only at the east clinic.
nurse-lead | user | - | The lead nurse is Carla Mendez | Ask her about schedules.
holiday-closing | fact | - | The clinic closes between Christmas and New Year | Urgent calls go to the hospital.
staff-meeting | fact | - | The staff meeting is on Tuesday at 12:30 | Lunch is provided.
staff-meeting-moved | fact | - | The staff meeting is on Thursday at 12:30 | Moved because of the cleaners.
training-day | fact | - | Training day is the last Friday of the quarter | The clinic closes at noon.
patient-portal | reference | - | The patient portal is at https://portal.birch.example | Password resets take five minutes.
website | reference | - | The website runs on WordPress 6.8 | Updates are applied monthly.
website-host | reference | - | The website is hosted at Bluehost | Renewal is in September.
domain-name | fact | - | The domain birch.example renews in October | Registered at Namecheap.
email-host | fact | - | Email is hosted by Microsoft 365 | Twelve mailboxes.
shared-mailbox | fact | - | The shared mailbox is info@birch.example | Three people watch it.
referral-mailbox | fact | - | The referral mailbox is referrals@birch.example | Checked twice a day.
calendar-colors | preference | - | Likes blue for clinic events in the calendar | Green is for family.
friendly-tone | preference | - | Prefers a friendly tone in patient letters | Avoid medical terms.
formal-tone | preference | - | Prefers a formal tone in insurer letters | Quote the claim number.
bullet-lists | preference | - | Prefers bullet lists in summaries | At most five.
no-calls | preference | - | Does not like phone calls after 17:00 | Send a message instead.
evening-summary | preference | - | Wants a daily summary in the evening | After 18:00.
morning-summary | preference | - | Wants a daily summary in the morning | Before 08:00.
pdf-reports | preference | - | Prefers PDF for reports | Spreadsheets only for data.
font-size | preference | - | Prefers large text in documents | At least 12 point.
spelling | preference | - | Uses American spelling | Also for letters to Canada.
coffee | preference | - | Drinks tea, not coffee | For meeting orders.
travel-seat | preference | - | Prefers an aisle seat | On flights over two hours.
hotel | preference | - | Prefers hotels near the venue | Budget is 180 dollars a night.
airport | user | - | Home airport is Portland | Parks at the long-stay lot.
spouse | user | - | Partner is named Joel | His birthday is in May.
kids-school | user | - | The children go to Alder School | Pickup is at 15:10.
soccer | user | - | Soccer practice is on Wednesday at 17:00 | At the Alder field.
piano | user | - | Piano lessons are on Thursday at 16:00 | The teacher is Ms. Wu.
dentist | user | - | The dentist is Dr. Kim | Next visit in March.
car-service | user | - | The car needs service every 10000 miles | The garage is Oak Auto.
garbage | user | - | Trash is collected on Friday morning | Recycling every other week.
trip-lisbon | project | lisbon | The flight leaves at 07:40 | Terminal 2.
trip-lisbon-hotel | project | lisbon | The hotel is the Miradouro | Check-in is at 15:00.
trip-lisbon-late | project | lisbon | The flight leaves at 09:25 | The airline changed it.
trip-oslo | project | oslo | The flight leaves at 12:10 | Terminal 1.
trip-oslo-hotel | project | oslo | The hotel is the Nordlys | Check-in is at 16:00.
grant-deadline | project | grant | The grant application is due on 2027-02-01 | Send it as one PDF.
grant-budget | project | grant | The grant budget is 40000 dollars | Equipment is at most half.
grant-contact | project | grant | The grant officer is Helen Moss | Answers within a week.
remodel-start | project | remodel | The remodel starts on March 8 | Room 2 is closed for a week.
remodel-contractor | project | remodel | The contractor is Fir Builders | Paid in three parts.
remodel-colors | project | remodel | The waiting room walls are light green | The trim stays white.
kareo-export | fact | /kareo | Kareo exports use comma-separated files | Dates are month first.
kareo-timeout | fact | /kareo | Kareo signs out after 20 minutes | Save the claim first.
quickbooks-year | fact | /quickbooks | The fiscal year starts in July | Close June before opening it.
quickbooks-accountant | fact | /quickbooks | The accountant is Rosa Lind | She has her own login.
payroll-day | fact | - | Payroll is on the 15th and the last day | Hours are due two days before.
payroll-provider | fact | - | Payroll is done by Gusto | New hires fill in their own forms.
medicine-fridge | fact | - | The medicine fridge must stay at 4 degrees | The log is on the door.
vaccine-order | fact | - | Vaccines are ordered in August | At least 200 doses.
wifi-patients | fact | - | Patient wifi is Birch-Guest | No password.
wifi-devices | fact | - | Device wifi is Birch-Med | Only for equipment.
remote-access | fact | - | Remote access is enabled for doctors | With a second factor.
remote-access-off | fact | - | Remote access is disabled for doctors | Since the security review.
hipaa-officer | user | - | The privacy officer is Carla Mendez | Reports go to her first.
old-records | fact | - | Paper records are kept for 10 years | Stored at Iron Mountain.
key-safe | fact | - | The spare keys are in the safe in room 4 | Two people know the code.
`), conflicts: [
  ["fax-number", "fax-number-new"], ["billing-contact", "billing-contact-2"], ["imaging-server", "imaging-server-moved"],
  ["router", "router-new"], ["staff-meeting", "staff-meeting-moved"], ["evening-summary", "morning-summary"],
  ["trip-lisbon", "trip-lisbon-late"], ["remote-access", "remote-access-off"],
] };

// Longer notes with several statements each, many about sibling things in one
// scope: the hard case. The first measurement (0 of 3 found, 2 false warnings)
// led to one change of the rules, so this set is not held out any more.
export const LONG_NOTES = { memories: parse(`
site-harbor | fact | - | Harbor site overview | Harbor has 60 desks on two floors. The network switch is SW-11. The internet line is 1 Gbps. The local contact is Lena Ortiz. Deliveries arrive before 10:00.
site-mill | fact | - | Mill Road site overview | Mill Road has 25 desks on one floor. The network switch is SW-21. The internet line is 500 Mbps. The local contact is Joost Bakker. Deliveries arrive before 12:00.
site-quay | fact | - | Quay warehouse overview | The warehouse has 8 desks. The network switch is SW-31. The internet line is 200 Mbps. The local contact is Ines Vos. The gate opens at 06:30.
app-ledger | project | - | Ledger application setup | Ledger runs on APP04. The database is on SQL05. The service account is svc-ledger. Restarts take 5 minutes. The vendor is Finlo.
app-roster | project | - | Roster application setup | Roster runs on APP07. The database is on SQL06. The service account is svc-roster. Restarts take 2 minutes. The vendor is Shiftwise.
app-stock | project | - | Stock application setup | Stock runs on APP09. The database is on SQL05. The service account is svc-stock. Restarts take 10 minutes. The vendor is Parcelo.
app-ledger-move | project | - | Ledger moved to a new server | Ledger runs on APP14 since the autumn. The old server is switched off. Shortcuts were updated by group policy.
backup-policy-servers | fact | - | Backup policy for servers | Full backups run on Sunday. Incremental backups run at 22:00. Retention is 30 days. The target is NAS01.
backup-policy-laptops | fact | - | Backup policy for laptops | OneDrive keeps the user folders. Retention is 90 days. Nothing else on the laptop is saved.
backup-policy-cloud | fact | - | Backup policy for cloud mail | The backup runs at 23:00. Retention is 365 days. The target is the Dublin region.
vendor-finlo | reference | - | Finlo support details | Support is open from 08:00 to 18:00. The contract number is F-2210. The account manager is Petra Klein. The contract ends in June.
vendor-shiftwise | reference | - | Shiftwise support details | Support is open from 09:00 to 17:00. The contract number is S-881. The account manager is Rob Hale. The contract ends in October.
vendor-parcelo | reference | - | Parcelo support details | Support is available by mail only. The account manager is Iris Tan. They answer within 2 days.
onboarding-steps | reference | - | How new starters are set up | The laptop is ordered two weeks ahead. The account is created on the first day. The badge is made at reception. The manager gets a checklist.
offboarding-steps | reference | - | How leavers are handled | The account is disabled at 17:00 on the last day. The mailbox is kept for 60 days. The laptop is returned to Harbor.
vpn-notes | fact | - | VPN behaviour to remember | The VPN disconnects after 8 hours. The client version is 5.1.8. Split tunnelling is off. The gateway is vpn.harbor.example.
vpn-upgrade | fact | - | VPN client upgrade in January | The client version is 5.2.0 after the upgrade. The rollout starts with IT. Users see one prompt.
wsus-notes | fact | - | How updates are approved | Test machines get updates on Wednesday. Production gets them on Sunday. Drivers are never approved. The server is UPD01.
sccm-notes | fact | - | How software is deployed | Test machines get packages on Monday. Production gets them on Thursday. The server is CM01. Logs are in C:\\Windows\\CCM\\Logs.
printer-notes | fact | - | How printers are deployed | Printers are assigned by group policy. The print server is PRT01. The default driver is the universal one. Color is off by default.
print-server-change | fact | - | Print server replacement | The print server is PRT03. The queues kept their names. The old one is gone.
phone-notes | fact | - | Phone system facts | Extensions have 4 digits. The provider is Voys. Voicemail is kept for 30 days. The reception number is 4400.
meeting-ops | fact | - | Operations meeting details | The meeting is on Monday at 09:30. Omar runs it. Notes are in the shared notebook. It lasts 30 minutes.
meeting-projects | fact | - | Projects meeting details | The meeting is on Thursday at 11:00. Maya runs it. Notes are in the project folder. It lasts 45 minutes.
meeting-vendors | fact | - | Vendor call details | The call is on the first Tuesday of the month. Petra joins from Finlo. Notes go to Maya.
report-weekly | preference | - | How the weekly report should look | It starts with open incidents. It is one page. It goes to Maya on Friday. Numbers come before explanations.
report-monthly | preference | - | How the monthly report should look | It starts with the budget. It is three pages. It goes to the directors on the 5th. Charts are welcome.
writing-style | preference | - | Writing style for mail | Sentences are short. The greeting is the first name. The sign-off is Best regards. No exclamation marks.
writing-style-docs | preference | - | Writing style for manuals | Steps are numbered. The reader is a new colleague. Screenshots are cropped. Buttons are in bold.
script-rules | preference | - | Rules for scripts | Scripts log to C:\\Logs. The first line names the author. Passwords come from the vault. Changes need a dry run.
migration-files | project | - | File server migration notes | The new server is FS03. The cut-over is on February 14. The old shares stay read-only for 30 days. Robocopy runs at night.
migration-mail | project | - | Mail migration notes | The last mailboxes move on March 3. The old server is EX02. The freeze lasts 2 days. Users restart Outlook once.
migration-phones | project | - | Phone migration notes | The new provider starts on April 1. The old contract runs until May. Numbers stay the same.
laptop-order | reference | - | Ordering laptops | The supplier is Centralpoint. Delivery takes 10 days. The order needs a cost code. The standard model is the Latitude 5450.
phone-order | reference | - | Ordering phones | The supplier is Belsimpel. Delivery takes 3 days. The order needs a manager's approval. The standard model is the Galaxy A56.
monitor-order | reference | - | Ordering monitors | The supplier is Centralpoint. Delivery takes 5 days. Two are allowed per desk.
incident-storage | fact | - | Storage outage lesson | The controller failed on 2026-05-11. The fix was a firmware update. The array is ME5. Support answered in 4 hours.
incident-dns | fact | - | DNS outage lesson | The forwarder failed on 2026-07-02. The fix was a second forwarder. Clients recovered in 15 minutes.
training-budget | fact | - | Training budget rules | The budget is 1500 euros per person. Courses need approval from Maya. Travel is separate.
travel-rules | fact | - | Travel rules | The budget is 160 euros a night. Trains are second class. Receipts are due within 30 days.
`), conflicts: [
  ["app-ledger", "app-ledger-move"], ["vpn-notes", "vpn-upgrade"], ["printer-notes", "print-server-change"],
] };
