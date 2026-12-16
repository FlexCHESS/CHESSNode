/*
*   FlexCHESS - CHESS node - CHESS network core API
*   tim@toshiba-bril.com
*
*   CHESSNetworkController exposes the CHESS node's core HTTP API, backed by an Azure Digital
*   Twins instance that models each registered CHESS asset (battery, EV charger, heat pump, etc.):
*     - /register            - register/deregister a CHESS node's assets against the DT
*     - /capability/{id}      - read/write an asset's AAS submodel capability metadata on its twin
*     - /status, /status/{id} - read/write an asset's CHESS flexibility windows (its EMS-sourced
*                               charge/discharge/curtail templates, each with a cost, a capacity
*                               and a validity window)
*     - /current              - proxies the EMS adapter's live status (including current SOC) from
*                               aasserver, used as the "now" snapshot the day-ahead endpoint below
*                               anchors its first period to
*     - /run                  - runs the optimiser over a set of OptimiserIn requests and
*                               aggregates the result into cost/carbon KPIs
*     - /run/dayahead         - computes a 24h (rolling, anchored to now rather than midnight)
*                               shave-then-replenish-then-curtail schedule across the fleet's
*                               discharge/charge/curtailment resources (see AllocateDayAhead /
*                               RunAllocationPass / FlexResource below), tracking each SOC-reading
*                               asset's own stored-energy trajectory across the whole day (seeded
*                               from its real SOC right now) rather than treating its current SOC
*                               as a single flat allowance for the day - so discharging is bounded
*                               by whatever's actually stored at the time, charging is bounded by
*                               whatever headroom is actually free at the time, and either one
*                               recovers the asset's full nameplate capacity for the other once the
*                               opposite action has happened - then dispatches the result via the
*                               EMS adapter
*/

using IO.Swagger.Attributes;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Swashbuckle.AspNetCore.Annotations;
using System.ComponentModel.DataAnnotations;
using System;
using Newtonsoft.Json;
using Azure;
using Azure.DigitalTwins.Core;
using Microsoft.Azure.Devices.Shared;
using System.Collections.Generic;
using System.Linq;
using IoT.Services;
using IO.Swagger.Models;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text;
using Microsoft.AspNetCore.Http.HttpResults;
using System.Globalization;
using MQTTnet.Client;
using MQTTnet.Extensions.TopicTemplate;
using System.Threading.Tasks;
using System.Threading;
using Newtonsoft.Json.Linq;

namespace IO.Swagger.Controllers
{

      

    // The main CHESS data structure
    public class CHESS
    {

        public IoT.Services.ChessAdapter adapter { get; set; }
        public IoT.Services.Chess[] chess { get; set; }

    }

    // CHESS status object

    public class CHESSStatus
    {
        public String identifier { get; set; }
        public String location { get; set; }
        public String id { get; set; }
        public String currentStatus { get; set; }
        public IoT.Services.ChessStatus[] status { get; set; }
        public Double[] dayahead { get; set; }
    }


    [ApiController]
    public partial class CHESSNetworkController : Controller
    {


        // DT Data
        public class DTData
        {

            public String Id {get; set;}
            public String DataType {get; set;}
            public String LevelType {get; set;}
            public String ValueFormat {get; set;}
            public String Symbol {get; set;}
            public String Unit {get; set;}
            public Double Value {get; set;}

        }



        protected Double dtLookup(DTData[] dtData, String id)
        {

            foreach (DTData data in dtData)
            if (data.Id.EndsWith(id)) return data.Value;

            return 0;
        }

        public static async void Handle_Received_Message(String server, String subject_name, String chessId)
        {

            /*
             * Subscribes to a topic and processes the received message.
             */

            var mqttFactory = new MQTTnet.MqttFactory();

            Console.WriteLine("MQTT - " + server + " " + subject_name + " " + chessId);

            using (var mqttClient = mqttFactory.CreateMqttClient())
            {
                var mqttClientOptions = new MqttClientOptionsBuilder().WithTcpServer("uudex.default.svc", 1883).WithCredentials(Program.uudexUser, Program.uudexPass).Build();

                String query = "SELECT DT.$dtId FROM DIGITALTWINS twin JOIN DT RELATED twin.submodelElement WHERE twin.$dtId = '" + subject_name + "'";

                Pageable<BasicDigitalTwin> smeResponse = Program.dtClient.Query<BasicDigitalTwin>(query);

                // Setup message handling before connecting so that queued messages
                // are also handled properly. When there is no event handler attached all
                // received messages get lost.
                mqttClient.ApplicationMessageReceivedAsync += e =>
                {


                    String message = System.Text.Encoding.Default.GetString(e.ApplicationMessage.Payload);

                    String topic = e.ApplicationMessage.Topic.Replace("/", "-");

                    Console.WriteLine("Got message " + topic + " " + message);

                    var telemetry = JObject.Parse(message);


                    if (message != null)
                    {

                        foreach (BasicDigitalTwin smeTwin in smeResponse)
                            if (topic.Contains(smeTwin.Id.Substring(chessId.Length + 4)))
                            {
                                Response<IoT.Services.DataSpecificationIEC61360> dataResponse = Program.dtClient.GetDigitalTwin<IoT.Services.DataSpecificationIEC61360>(smeTwin.Id.Substring(4));

                                if (dataResponse != null)
                                {



                                    var value = telemetry["value"];

                                    Console.WriteLine("Value " + value);

                                    if (!value.Contains(dataResponse.Value.Value))
                                    {

                                        JsonPatchDocument patch = new JsonPatchDocument();

                                        if (dataResponse.Value.Value != null)
                                            patch.AppendReplace("/value", (string)value);
                                        else
                                            patch.AppendAdd("/value", (string)value);

                                        Console.WriteLine("Updating " + dataResponse.Value.Id);

                                        Response response = Program.dtClient.UpdateDigitalTwin(dataResponse.Value.Id, patch);
                                    }

                                }


                            }


                    }

                    return Task.CompletedTask;
                };

                var connectResult = mqttClient.ConnectAsync(mqttClientOptions, CancellationToken.None);




                if (connectResult.Result.ResultCode == MqttClientConnectResultCode.Success)
                {
                    Console.WriteLine("Connected to MQTT broker successfully.");

                    await mqttClient.SubscribeAsync("N/#");

                    Console.WriteLine("MQTT client subscribed to topic.");

                    while (true)
                        Thread.Sleep(1000);
                }


            }

        }
        public class Token
        {
            public String sub { get; set; }
            public String aut { get; set; }
            public String aud { get; set; }
            public String nbf { get; set; }
            public String azp { get; set; }
            public String scope { get; set; }
            public String iss { get; set; }
            public String exp { get; set; }
            public String iat { get; set; }
            public String jti { get; set; }
            public String location { get; set; }
            public String uri { get; set; }

            public Token() { }
        }
        //Function to decode JWT token
        private Token decodeToken(String token)
        {
            String str = token.Substring(token.IndexOf(".") + 1, token.LastIndexOf(".") - token.IndexOf(".") - 1);
            if (str.Length % 4 != 0)
                str += new String('=', 4 - str.Length % 4);

            byte[] data = Convert.FromBase64String(str);
            string decodedString = System.Text.Encoding.UTF8.GetString(data);
            Token jwt = JsonConvert.DeserializeObject<Token>(decodedString);


            return jwt;
        }

        //Get the subject attributes for a twin from the ADT model
        private String getSubjectAttribute(IoT.Services.Chess twin)
        {
            String query = "SELECT DT.$dtId FROM DIGITALTWINS twin JOIN DT RELATED twin.targetSubjectAttributes WHERE twin.$dtId = '" + twin.Id + "AccessControlPermissions'";

            // get the permissions from subject attriubtes for the submodel
            Pageable<BasicDigitalTwin> attributeResponse = Program.dtClient.Query<BasicDigitalTwin>(query);
            String subjectAttribute = "";
            if (attributeResponse != null)
            {

                foreach (BasicDigitalTwin attribute in attributeResponse)
                {
                    subjectAttribute += " " + attribute.Id;
                }


            }
            else subjectAttribute = "default";
            return subjectAttribute;
        }

        // get the currect status of a chess
        private Boolean getStatus(ChessStatus status)
        {
            DateTime starttime;
            DateTime endtime;

            if (status.recurrence == null) return false;
            
            if (status.recurrence.ToLower().Equals("daily") ||
                (status.recurrence.ToLower().Equals("weekdays") && ((DateTime.Today.DayOfWeek != DayOfWeek.Saturday) && (DateTime.Today.DayOfWeek != DayOfWeek.Sunday))) ||
                (status.recurrence.ToLower().Equals("weekends") && ((DateTime.Today.DayOfWeek == DayOfWeek.Saturday) || (DateTime.Today.DayOfWeek == DayOfWeek.Sunday))))
            {

                starttime = DateTime.ParseExact(status.starttime + ":00", "HH:mm:ss",
                                        CultureInfo.InvariantCulture);
                endtime = DateTime.ParseExact(status.endtime + ":00", "HH:mm:ss",
                                        CultureInfo.InvariantCulture);

                if (starttime <= DateTime.Now && endtime > DateTime.Now)
                    return true;


            }

            return false;
        }

        // Get -  remote HTTP request
        private string Get(string uri, String token)
        {
            HttpWebRequest request = (HttpWebRequest)WebRequest.Create(uri);
            request.AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate;
            if (token != null)
                request.Headers.Add("Authorization", token);

            request.Timeout = 120000;
            using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
            using (Stream stream = response.GetResponseStream())
            using (StreamReader reader = new StreamReader(stream))
            {
                return reader.ReadToEnd();
            }
        }

        // Post -  remote HTTP request
        private string Post(string uri, string json, string token)
        {
            HttpWebRequest request = (HttpWebRequest)WebRequest.Create(uri);
            request.AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate;
            request.Timeout = 120000;
            if (token != null)
                request.Headers.Add("Authorization", token);

            var data = Encoding.ASCII.GetBytes(json);

            request.Method = "POST";
            request.ContentType = "application/json";
            request.ContentLength = data.Length;

            using (var stream = request.GetRequestStream())
            {
                stream.Write(data, 0, data.Length);
            }

            var response = (HttpWebResponse)request.GetResponse();

            var responseString = new StreamReader(response.GetResponseStream()).ReadToEnd();

            return responseString;
        }

        /// <summary>
        /// Remove a registered CHESS / CHESS adapter
        /// </summary>
        /// <remarks>Remove a registered CHESS from a CHESS node</remarks>
        /// <param name="uri"></param>
        /// <response code="200">ok</response>
        /// <response code="401">unauthorized</response>
        /// <response code="404">not found</response>
        [HttpDelete]
        [Route("/register")]
        [Route("/chess/1.0/register")]
        [Route("/coreapi/1.0/register")]
        [ValidateModelState]
        [SwaggerOperation("RegisterCHESSDelete")]
        [SwaggerResponse(statusCode: 200, type: typeof(IoT.Services.ChessAdapter), description: "CHESS removed successfully")]
        [SwaggerResponse(statusCode: 400, type: typeof(Result), description: "Bad Request, e.g. the request parameters of the format of the request body is wrong.")]
        [SwaggerResponse(statusCode: 401, type: typeof(Result), description: "Unauthorizaed")]
        [SwaggerResponse(statusCode: 403, type: typeof(Result), description: "Forbidden")]
        [SwaggerResponse(statusCode: 404, type: typeof(Result), description: "Not Found")]
        [SwaggerResponse(statusCode: 409, type: typeof(Result), description: "Conflict, a resource which shall be created exists already. Might be thrown if a Submodel or SubmodelElement with the same ShortId is contained in a POST request.")]
        [SwaggerResponse(statusCode: 500, type: typeof(Result), description: "Internal Server Error")]
        [SwaggerResponse(statusCode: 0, type: typeof(Result), description: "Default error handling for unmentioned status codes")]

        public virtual IActionResult RegisterCHESSDelete([FromQuery][Required] String uri, [FromHeader] String Authorization)
        {

            if (Authorization == null)
                return StatusCode(401);

            /// TODO - here we  deregister a registered CHESS !

            return StatusCode(404);

        }

        /// <summary>
        /// Register CHESS assets using a CHESS adapter with the digital twin environment
        /// </summary>
        /// <remarks>Register CHESS with a CHESS node and update the digital twin</remarks>
        /// <param name="body"></param>
        /// <response code="200">ok</response>
        /// <response code="401">unauthorized</response>
        /// <response code="404">not found</response>
        [HttpPost]
        [Route("/register")]
        [Route("/chess/1.0/register")]
        [Route("/coreapi/1.0/register")]
        [Consumes("application/json")]
        [Produces("text/plain")]
        [ValidateModelState]
        [SwaggerOperation("RegisterCHESSPost")]
        [SwaggerResponse(statusCode: 200, type: typeof(IoT.Services.Chess), description: "CHESS created successfully")]
        [SwaggerResponse(statusCode: 400, type: typeof(Result), description: "Bad Request, e.g. the request parameters of the format of the request body is wrong.")]
        [SwaggerResponse(statusCode: 401, type: typeof(Result), description: "Unauthorizaed")]
        [SwaggerResponse(statusCode: 403, type: typeof(Result), description: "Forbidden")]
        [SwaggerResponse(statusCode: 404, type: typeof(Result), description: "Not Found")]
        [SwaggerResponse(statusCode: 409, type: typeof(Result), description: "Conflict, a resource which shall be created exists already. Might be thrown if a Submodel or SubmodelElement with the same ShortId is contained in a POST request.")]
        [SwaggerResponse(statusCode: 500, type: typeof(Result), description: "Internal Server Error")]
        [SwaggerResponse(statusCode: 0, type: typeof(Result), description: "Default error handling for unmentioned status codes")]


        public virtual IActionResult RegisterCHESSPost([Required][FromBody][SwaggerRequestBody("application/json")] CHESS body, [FromHeader] String Authorization, [FromQuery] String chessnode)
        {

            if (Authorization == null)
                return StatusCode(401);

            // Need to use token to authorize the access
            Token token = decodeToken(Authorization);

            if (!token.scope.Contains("saFlexibilityProvider"))
                return StatusCode(403);

            // check if it already exists !

            String query = "SELECT $dtId FROM  DigitalTwins  where $metadata.$model = 'dtmi:com:flexchess:chessadapter;1' and $dtId = '" + body.adapter.identifier + "'";
            try
            {

                Pageable<IoT.Services.ChessAdapter> twinResponse = Program.dtClient.Query<IoT.Services.ChessAdapter>(query);
                Boolean registered = false;
                if (twinResponse != null)
                {
                    // Get the digital twin !

                    foreach (IoT.Services.ChessAdapter twin in twinResponse)
                    {

                        // Create a patch document and update DT
                        if (twin.Id.Equals(body.adapter.Id))
                        {
                            Console.WriteLine("Already registered - " + twin.Id);
                            registered = true;
                        }
                    }
                }
                if (!registered)
                    Program.dtClient.CreateOrReplaceDigitalTwin(body.adapter.identifier, body.adapter);

            }
            catch (Exception ex)
            {
                return StatusCode(404);
            }



            try
            {
                String result = "[";


                // look for each CHESS to see if is already exists
                Boolean found = false;
                foreach (IoT.Services.Chess chess in body.chess)
                {

                    // Get the existing CHESS adapter DT 
                    query = "SELECT twin.$dtId FROM DIGITALTWINS twin JOIN DT RELATED twin.contains WHERE DT.$dtId = '" + chess.Id + "'";
                    Pageable<IoT.Services.ChessAdapter> twinResponse = Program.dtClient.Query<IoT.Services.ChessAdapter>(query);
                    if (twinResponse == null || twinResponse.Count() == 0)
                    {


                        try
                        {
                            // No DT found for this CHESS 
                           
                            IoT.Services.Chess newtwin = Program.dtClient.CreateOrReplaceDigitalTwin(chess.Id, chess);

                            AccessPermissionRule accessPermissionRule = new AccessPermissionRule();
                            accessPermissionRule.Id = chess.Id + "AccessControlPermissions";

                            Program.dtClient.CreateOrReplaceDigitalTwin(chess.Id+"AccessControlPermissions", accessPermissionRule);

                            var relationship = new BasicRelationship
                            {
                                TargetId = newtwin.Id,
                                Name = "contains"
                            };
                            string relId = $"{body.adapter.identifier}-contains->{newtwin.Id}";
                            Program.dtClient.CreateOrReplaceRelationship(body.adapter.identifier, relId, relationship);
                            Console.WriteLine("Created contains relationship successfully");



                            AccessPermissionRuleTargetSubjectAttributesRelationship rel = new AccessPermissionRuleTargetSubjectAttributesRelationship
                            {
                                TargetId = "saFlexibilityProvider" + chessnode,
                                Name = "targetSubjectAttributes"
                            };
                            relId = $"{newtwin.Id}AccessControlPermissions->saFlexibilityProvider{chessnode}";
                            Program.dtClient.CreateOrReplaceRelationship(newtwin.Id + "AccessControlPermissions", relId, rel);
                            Console.WriteLine("Created permission relationship successfully");

                        }
                        catch (RequestFailedException e)
                        {
                            Console.WriteLine($"Create DT error: {e.Status}: {e.Message}");
                            result += "{\"Error\":\"Not able to create the DT relationship " + chess.Id + "\"},";
                        }

                    }
                    else
                    {
                        Console.WriteLine("CHESS is already registered - " + chess.Id);

                    }

                    try
                    {
                        // Now create the telemetry subject and subscribe to it
                        Boolean subscribed = false;
                        foreach (Subject subject in Program.uudexSubjects)
                        {

                            Console.WriteLine("Looking for subject " + subject.subject_name + " matching " + chess.Id + "telemetry");

                            if (subject.subject_name.Equals(chess.Id + "telemetry"))
                            {
                                Console.WriteLine("Found " + subject.subject_name);

                                result += "{\"id\":\"" + chess.Id + "\", \"topic\":\"" + subject.subscription.subscription_uuid + "\"},";
                                subscribed = true;

                                if (chess.standard.Contains("MQTT"))
                                    Task.Run(() => Handle_Received_Message(chess.identifier, subject.subscription.subject_name, chess.Id));
                                break;
                            }

                        }
                        if (!subscribed)
                        {
                            String sub = Program.createSubject(chess.Id);
                            Console.WriteLine("Subject " + sub);
                            SubscribeSubject ss = Program.subscribe(0, sub);
                            result += "{\"id\":\"" + chess.Id + "\", \"topic\":\"" + ss.subscription_uuid + "\"},";
                            if (chess.standard.Contains("MQTT"))
                                Task.Run(() => Handle_Received_Message(chess.identifier, ss.subject_name, chess.Id));
                        }



                    }
                    catch (Exception ex)
                    {
                        Console.WriteLine("Error subscribing " + ex.ToString());
                    }


                }

                return Json(JsonConvert.DeserializeObject(result.Trim(',') + "]"));
            }
            catch (Exception ex)
            {
                Console.WriteLine("Error " + ex.ToString());
                return StatusCode(500);
            }
        }

        /// <summary>
        /// Get the capabilities for a CHESS asset
        /// </summary>
        /// <remarks>Get capability of a CHESS from the digital twin</remarks>
        /// <param name="id"></param>
        /// <response code="200">ok</response>
        /// <response code="401">unauthorized</response>
        /// <response code="404">not found</response>
        [HttpGet]
        [Route("/capability/{id}")]
        [Route("/chess/1.0/capability/{id}")]
        [ValidateModelState]
        [SwaggerOperation("CapabilityCHESSGet")]
        [SwaggerResponse(statusCode: 200, type: typeof(IoT.Services.Chess), description: "CHESS capability retrieved successfully")]
        [SwaggerResponse(statusCode: 400, type: typeof(Result), description: "Bad Request, e.g. the request parameters of the format of the request body is wrong.")]
        [SwaggerResponse(statusCode: 401, type: typeof(Result), description: "Unauthorizaed")]
        [SwaggerResponse(statusCode: 403, type: typeof(Result), description: "Forbidden")]
        [SwaggerResponse(statusCode: 404, type: typeof(Result), description: "Not Found")]
        [SwaggerResponse(statusCode: 409, type: typeof(Result), description: "Conflict, a resource which shall be created exists already. Might be thrown if a Submodel or SubmodelElement with the same ShortId is contained in a POST request.")]
        [SwaggerResponse(statusCode: 500, type: typeof(Result), description: "Internal Server Error")]
        [SwaggerResponse(statusCode: 0, type: typeof(Result), description: "Default error handling for unmentioned status codes")]

        public virtual IActionResult CapabilityCHESSGet([FromRoute] String id, [FromHeader] String Authorization)
        {

            if (Authorization == null)
                return StatusCode(401);

            // Here we get the capabilities of a registered CHESS !
            Token token = decodeToken(Authorization);


            List<IoT.Services.Chess> res = new List<IoT.Services.Chess>();

            String query = "SELECT * FROM  DigitalTwins  where $metadata.$model = 'dtmi:com:flexchess:chess;1'";
            if (id != null) query += " and $dtId='" + id + "'";
            try
            {

                Pageable<IoT.Services.Chess> twinResponse = Program.dtClient.Query<IoT.Services.Chess>(query);

                if (twinResponse != null)
                {
                    // Get the digital twin !

                    foreach (IoT.Services.Chess twin in twinResponse)
                    {
                        String subjectAttribute = getSubjectAttribute(twin);

                        // check to authorize access
                        if (subjectAttribute.Equals("") || ((token.location == null || subjectAttribute.Contains(token.location)) &&
                            (token.uri == null || subjectAttribute.Contains(token.uri)) && subjectAttribute.Contains(token.scope + token.aud)))
                        {

                            String submodels = "";
                            CHESSSubjectDefinition subject = null;
                            query = "SELECT DT.$dtId FROM DIGITALTWINS twin JOIN DT RELATED twin.contains WHERE twin.$dtId = '" + twin.Id + "'  and  DT.$metadata.$model = 'dtmi:digitaltwins:aas:Submodel;1'";
                            Pageable<BasicDigitalTwin> smResponse = Program.dtClient.Query<BasicDigitalTwin>(query);
                            foreach (BasicDigitalTwin smTwin in smResponse)
                            {

                                if (smTwin != null)
                                    submodels += smTwin.Id.Replace(twin.Id, "") + " ";
                            }

                            foreach (CHESSSubjectDefinition sub in Program.uudexStatusSubjects)
                            {
                                if (sub.subject_name.Contains(twin.Id))
                                {
                                    subject = sub;

                                }
                            }
                            if (subject != null)
                                twin.Contents.Add("status", subject);

                            twin.Contents.Add("submodels", submodels);
                            res.Add(twin);


                        }
                    }
                }
            }
            catch (Exception ex)
            {
                return this.NotFound(ex.Message);
            }

            return Json(res);


        }


        /// <summary>
        /// Get the flexibility status profile for a CHESS asset
        /// </summary>
        /// <remarks>Get status of the registered CHESS frm the digital twin</remarks>
        /// <param name="id"></param>
        /// <response code="200">ok</response>
        /// <response code="401">unauthorized</response>
        /// <response code="404">not found</response>
        [HttpGet]
        [Route("/status/{id}")]
        [Route("/chess/1.0/status/{id}")]
        [ValidateModelState]
        [SwaggerOperation("statusCHESSGet")]
        [SwaggerResponse(statusCode: 200, type: typeof(CHESSStatus), description: "CHESS status retrieved successfully")]
        [SwaggerResponse(statusCode: 400, type: typeof(Result), description: "Bad Request, e.g. the request parameters of the format of the request body is wrong.")]
        [SwaggerResponse(statusCode: 401, type: typeof(Result), description: "Unauthorizaed")]
        [SwaggerResponse(statusCode: 403, type: typeof(Result), description: "Forbidden")]
        [SwaggerResponse(statusCode: 404, type: typeof(Result), description: "Not Found")]
        [SwaggerResponse(statusCode: 409, type: typeof(Result), description: "Conflict, a resource which shall be created exists already. Might be thrown if a Submodel or SubmodelElement with the same ShortId is contained in a POST request.")]
        [SwaggerResponse(statusCode: 500, type: typeof(Result), description: "Internal Server Error")]
        [SwaggerResponse(statusCode: 0, type: typeof(Result), description: "Default error handling for unmentioned status codes")]

        public virtual IActionResult StatusCHESSGet([FromQuery] String service, [FromRoute][Required] String id, [FromHeader] String Authorization)
        {

            if (Authorization == null)
                return StatusCode(401);

            // Here we get the capabilities of a registered CHESS !
            Token token = decodeToken(Authorization);


            List<CHESSStatus> res = new List<CHESSStatus>();

            String query = "SELECT * FROM  DigitalTwins  where $metadata.$model = 'dtmi:com:flexchess:chess;1' and $dtId='" + id + "'";
            try
            {

                Pageable<IoT.Services.Chess> twinResponse = Program.dtClient.Query<IoT.Services.Chess>(query);

                if (twinResponse != null)
                {
                    // Get the digital twin !

                    foreach (IoT.Services.Chess twin in twinResponse)
                    {
                        String subjectAttribute = getSubjectAttribute(twin);

                        // check to authorize access
                        if (subjectAttribute.Equals("") || ((token.location == null || subjectAttribute.Contains(token.location)) &&
                            (token.uri == null || subjectAttribute.Contains(token.uri)) && subjectAttribute.Contains(token.scope + token.aud)))
                        {


                            //String status = Get("http://" + twin.identifier + "/status/" + id);
                            //CHESSStatus chessStatus = (CHESSStatus)JsonConvert.DeserializeObject(status);
                            CHESSStatus chessStatus = new CHESSStatus();
                            chessStatus.identifier = twin.identifier;
                            chessStatus.location = twin.location;
                            chessStatus.id = twin.Id;



                            query = "SELECT DT.$dtId FROM  DigitalTwins twin JOIN DT RELATED twin.contains WHERE twin.$dtId = '" + twin.Id + "' and  DT.$metadata.$model = 'dtmi:com:flexchess:chessstatus;1'";
                            try
                            {

                                Pageable<BasicDigitalTwin> statusResponse = Program.dtClient.Query<BasicDigitalTwin>(query);

                                if (statusResponse != null)
                                {
                                    Console.WriteLine("CHESS Status " +  Newtonsoft.Json.JsonConvert.SerializeObject(statusResponse));
                                    chessStatus.status = new IoT.Services.ChessStatus[statusResponse.Count()];
                                    int count = 0;
                                    foreach (BasicDigitalTwin tsId in statusResponse)
                                    {
                                     
                                        IoT.Services.ChessStatus twinStatus = Program.dtClient.GetDigitalTwin<IoT.Services.ChessStatus>(tsId.Id);
                                        if (service == null || twinStatus.service == null || (service.Contains(twinStatus.service) || twinStatus.service.Equals("all")))
                                        {
                                            chessStatus.status[count] = twinStatus;
                                            if (getStatus(twinStatus))
                                                chessStatus.currentStatus += (twinStatus.status + " " + twinStatus.capacity + ";");
                                            count++;
                                        }
                                    }
                                }
                            }
                            catch (Exception ex) { Console.WriteLine("Error - " + ex.ToString());  return StatusCode(500); }
                            query = "SELECT DT.$dtId FROM  DigitalTwins twin JOIN DT RELATED twin.contains WHERE twin.$dtId = '" + twin.Id + "' and  DT.$metadata.$model = 'dtmi:com:flexchess:chess:dayahead:forecast;1'";
                            try
                            {

                                Pageable<BasicDigitalTwin> statusResponse = Program.dtClient.Query<BasicDigitalTwin>(query);

               
                                if (statusResponse != null)
                                {
                                    
                                    
                                    foreach (BasicDigitalTwin tsId in statusResponse)
                                    {
                                     
                                       
                                        IoT.Services.ChessDayahead forecast = Program.dtClient.GetDigitalTwin<IoT.Services.ChessDayahead>(tsId.Id);
                                        if (forecast != null)
                                        {
                                            chessStatus.dayahead = forecast.dayahead;

                                            break;
                                        }
                                    }
                                }
                            }
                            catch (Exception ex) {  }

                            res.Add(chessStatus);

                        }
                    }
                }
            }
            catch (Exception ex)
            {
                return this.NotFound(ex.Message);
            }

            return Json(res);


        }

        /// <summary>
        /// Get the flexibility status profile for all CHESS assets
        /// </summary>
        /// <remarks>Get status of all registered CHESS from digital twin</remarks>
        /// <response code="200">ok</response>
        /// <response code="401">unauthorized</response>
        /// <response code="404">not found</response>
        [HttpGet]
        [Route("/status")]
        [Route("/chess/1.0/status")]
        [ValidateModelState]
        [SwaggerOperation("statusCHESSGetAll")]
        [SwaggerResponse(statusCode: 200, type: typeof(CHESSStatus), description: "CHESS status retrieved successfully")]
        [SwaggerResponse(statusCode: 400, type: typeof(Result), description: "Bad Request, e.g. the request parameters of the format of the request body is wrong.")]
        [SwaggerResponse(statusCode: 401, type: typeof(Result), description: "Unauthorizaed")]
        [SwaggerResponse(statusCode: 403, type: typeof(Result), description: "Forbidden")]
        [SwaggerResponse(statusCode: 404, type: typeof(Result), description: "Not Found")]
        [SwaggerResponse(statusCode: 409, type: typeof(Result), description: "Conflict, a resource which shall be created exists already. Might be thrown if a Submodel or SubmodelElement with the same ShortId is contained in a POST request.")]
        [SwaggerResponse(statusCode: 500, type: typeof(Result), description: "Internal Server Error")]
        [SwaggerResponse(statusCode: 0, type: typeof(Result), description: "Default error handling for unmentioned status codes")]

        public virtual IActionResult StatusCHESSGetAll([FromQuery] String service, [FromHeader] String Authorization)
        {

            if (Authorization == null)
                return StatusCode(401);

            // Here we get the capabilities of a registered CHESS !
            Token token = decodeToken(Authorization);


            List<CHESSStatus> res = new List<CHESSStatus>();

            String query = "SELECT * FROM  DigitalTwins  where $metadata.$model = 'dtmi:com:flexchess:chess;1'";
            try
            {

                Pageable<IoT.Services.Chess> twinResponse = Program.dtClient.Query<IoT.Services.Chess>(query);

                if (twinResponse != null)
                {
                    // Get the digital twin !

                    foreach (IoT.Services.Chess twin in twinResponse)
                    {
                        String subjectAttribute = getSubjectAttribute(twin);

                        // check to authorize access
                        if (subjectAttribute.Equals("") || ((token.location == null || subjectAttribute.Contains(token.location)) &&
                            (token.uri == null || subjectAttribute.Contains(token.uri)) && subjectAttribute.Contains(token.scope + token.aud)))
                        {

                            CHESSStatus chessStatus = new CHESSStatus();
                            chessStatus.identifier = twin.identifier;
                            chessStatus.location = twin.location;
                            chessStatus.id = twin.Id;


                            query = "SELECT DT.$dtId FROM  DigitalTwins twin JOIN DT RELATED twin.contains WHERE twin.$dtId = '" + twin.Id + "' and  DT.$metadata.$model = 'dtmi:com:flexchess:chessstatus;1'";
                            try
                            {

                                Pageable<BasicDigitalTwin> statusResponse = Program.dtClient.Query<BasicDigitalTwin>(query);

               
                                if (statusResponse != null)
                                {
                                    chessStatus.status = new IoT.Services.ChessStatus[statusResponse.Count()];
                                    int count = 0;
                                    foreach (BasicDigitalTwin tsId in statusResponse)
                                    {
                                     
                                       
                                        IoT.Services.ChessStatus twinStatus = Program.dtClient.GetDigitalTwin<IoT.Services.ChessStatus>(tsId.Id);
                                        if (service == null || twinStatus.service == null || (service.Contains(twinStatus.service) || twinStatus.service.Equals("all")))
                                        {
                                            chessStatus.status[count] = twinStatus;
                                            if (getStatus(twinStatus))
                                                chessStatus.currentStatus += (twinStatus.status + " " + twinStatus.capacity + ";");
                                            count++;
                                        }
                                    }
                                }   
                            } catch (Exception ex) { return StatusCode(500); }
                            query = "SELECT DT.$dtId FROM  DigitalTwins twin JOIN DT RELATED twin.contains WHERE twin.$dtId = '" + twin.Id + "' and  DT.$metadata.$model = 'dtmi:com:flexchess:chess:dayahead:forecast;1'";
                            try
                            {

                                Pageable<BasicDigitalTwin> statusResponse = Program.dtClient.Query<BasicDigitalTwin>(query);

               
                                if (statusResponse != null)
                                {
                                    
                                    
                                    foreach (BasicDigitalTwin tsId in statusResponse)
                                    {
                                     
                                       
                                        IoT.Services.ChessDayahead forecast = Program.dtClient.GetDigitalTwin<IoT.Services.ChessDayahead>(tsId.Id);
                                        if (forecast != null)
                                        {
                                            chessStatus.dayahead = forecast.dayahead;

                                            break;
                                        }
                                    }
                                }
                            }
                            catch (Exception ex) {  }

                            res.Add(chessStatus);

                        }
                    }
                }
            }
            catch (Exception ex)
            {
                return this.NotFound(ex.Message);
            }

            return Json(res);


        }

        /// <summary>
        /// Request the update of the flexibility status profile for a CHESS asset
        /// </summary>
        /// <remarks>Update the status of a registered CHESS in digital twin</remarks>
        /// <response code="200">ok</response>
        /// <response code="401">unauthorized</response>
        /// <response code="404">not found</response>
        [HttpPost]
        [Route("/status/{id}")]
        [Route("/chess/1.0/status/{id}")]
        [Consumes("application/json")]
        [ValidateModelState]
        [SwaggerOperation("statusCHESSSet")]
        [SwaggerResponse(statusCode: 200, type: typeof(IoT.Services.ChessStatus), description: "CHESS status updated successfully")]
        [SwaggerResponse(statusCode: 400, type: typeof(Result), description: "Bad Request, e.g. the request parameters of the format of the request body is wrong.")]
        [SwaggerResponse(statusCode: 401, type: typeof(Result), description: "Unauthorizaed")]
        [SwaggerResponse(statusCode: 403, type: typeof(Result), description: "Forbidden")]
        [SwaggerResponse(statusCode: 404, type: typeof(Result), description: "Not Found")]
        [SwaggerResponse(statusCode: 409, type: typeof(Result), description: "Conflict, a resource which shall be created exists already. Might be thrown if a Submodel or SubmodelElement with the same ShortId is contained in a POST request.")]
        [SwaggerResponse(statusCode: 500, type: typeof(Result), description: "Internal Server Error")]
        [SwaggerResponse(statusCode: 0, type: typeof(Result), description: "Default error handling for unmentioned status codes")]

        public virtual IActionResult StatusCHESSSet([FromRoute][Required] String id, [FromBody] CHESSStatus body, [FromHeader] String Authorization)
        {

            if (Authorization == null)
                return StatusCode(401);

            // Here we get the capabilities of a registered CHESS !
            Token token = decodeToken(Authorization);


            List<IoT.Services.ChessStatus> res = new List<IoT.Services.ChessStatus>();

            String query = "SELECT * FROM  DigitalTwins  where $metadata.$model = 'dtmi:com:flexchess:chess;1' and $dtId='" + id + "'";
            try
            {

                Pageable<IoT.Services.Chess> twinResponse = Program.dtClient.Query<IoT.Services.Chess>(query);

                if (twinResponse != null)
                {
                    // Get the digital twin !

                    foreach (IoT.Services.Chess twin in twinResponse)
                    {
                        String subjectAttribute = getSubjectAttribute(twin);
                        Console.WriteLine("Subject attributes " + twin.Id + " " + subjectAttribute);

                        // check to authorize access
                        if (subjectAttribute.Equals("") || ((token.location == null || subjectAttribute.Contains(token.location)) &&
                            (token.uri == null || subjectAttribute.Contains(token.uri)) && subjectAttribute.Contains(token.scope + token.aud)))
                        {


                            query = "SELECT DT.$dtId FROM  DigitalTwins twin JOIN DT RELATED twin.contains WHERE twin.$dtId = '" + id + "' and  DT.$metadata.$model = 'dtmi:com:flexchess:chessstatus;1'";
                            try
                            {

                                Pageable<IoT.Services.ChessStatus> statusResponse = Program.dtClient.Query<IoT.Services.ChessStatus>(query);

                                if (statusResponse != null)
                                {

                                    // we need to see if there is a change in the status or removal  / addition
                                    foreach (IoT.Services.ChessStatus status in statusResponse)
                                    {
                                        uint count = 1;
                                        Boolean found = false;
                                        foreach (IoT.Services.ChessStatus twinstatus in body.status)
                                        {
                                            // Set the status digital twin !

                                            uint index = (UInt32.Parse(status.Id.Substring(status.Id.LastIndexOf("-") + 1)));

                                            Console.WriteLine("Count " + count + " index " + index);
                                            if (index == count)
                                            {
                                                Console.WriteLine("Matched");
                                                twinstatus.Id = status.Id;
                                                Console.WriteLine("Updating status - " + status.Id + " " + body);
                                                JsonPatchDocument patch = new JsonPatchDocument();
                                                patch.AppendReplace("/capacity", twinstatus.capacity);
                                                patch.AppendReplace("/endtime", twinstatus.endtime);
                                                patch.AppendReplace("/starttime", twinstatus.starttime);
                                                patch.AppendReplace("/recurrence", twinstatus.recurrence);
                                                patch.AppendReplace("/status", twinstatus.status);
                                                patch.AppendReplace("/service", twinstatus.service);
                                                Response newtwin = Program.dtClient.UpdateDigitalTwin(status.Id, patch);
                                                found = true;
                                                res.Add(twinstatus);
                                                break;
                                            }

                                            count++;
                                        }


                                        // we need to delete the relationships first before the twin - ToDo
                                        //if (!found) Program.dtClient.DeleteDigitalTwin(status.Id);
                


                                    }

                                } else {
                                        // We need to create the digital twin status 
                                        int count = 1;
                                        foreach (IoT.Services.ChessStatus twinstatus in body.status)
                                        {                   
                                             twinstatus.Id = id + "-status-" + count;
                                             Program.dtClient.CreateOrReplaceDigitalTwin(twinstatus.Id, twinstatus);
                                             var relationship = new BasicRelationship
                                             {
                                                TargetId = twinstatus.Id,
                                                Name = "contains"
                                             };
                                             string relId = $"{id}-contains->{twinstatus.Id}";
                                             Program.dtClient.CreateOrReplaceRelationship(id, relId, relationship);
                                             count++;
                                        }
                                }

                                Program.publish(twin.Id, 0, body);
                            }
                            catch (Exception ex)
                            {
                                Console.WriteLine("error setting the status for DT " + id);
                                return StatusCode(500);
                            }
                        }

                    }
                } 
            }
            catch (Exception ex)
            {
                return this.NotFound(ex.Message);
            }

            return Json(res);


        }



        /// <summary>
        /// 
        /// </summary>
        /// <remarks>Update capability of a CHESS in the digital twin</remarks>
        /// <param name="body"></param>
        /// <response code="200">ok</response>
        /// <response code="401">unauthorized</response>
        /// <response code="404">not found</response>
        [HttpPost]
        [Route("/capability/{id}")]
        [Route("/chess/1.0/capability/{id}")]
        [Consumes("application/json")]
        [Produces("text/plain")]
        [ValidateModelState]
        [SwaggerOperation("CapabilityCHESSPost")]
        [SwaggerResponse(statusCode: 200, type: typeof(Result), description: "CHESS capability updated successfully")]
        [SwaggerResponse(statusCode: 400, type: typeof(Result), description: "Bad Request, e.g. the request parameters of the format of the request body is wrong.")]
        [SwaggerResponse(statusCode: 401, type: typeof(Result), description: "Unauthorizaed")]
        [SwaggerResponse(statusCode: 403, type: typeof(Result), description: "Forbidden")]
        [SwaggerResponse(statusCode: 404, type: typeof(Result), description: "Not Found")]
        [SwaggerResponse(statusCode: 409, type: typeof(Result), description: "Conflict, a resource which shall be created exists already. Might be thrown if a Submodel or SubmodelElement with the same ShortId is contained in a POST request.")]
        [SwaggerResponse(statusCode: 500, type: typeof(Result), description: "Internal Server Error")]
        [SwaggerResponse(statusCode: 0, type: typeof(Result), description: "Default error handling for unmentioned status codes")]

        public virtual IActionResult CapabilityCHESSPost([Required][FromBody][SwaggerRequestBody("application/json")] Chess body, [FromRoute][Required] String id, [FromHeader] String Authorization)
        {


            if (Authorization == null)
                return StatusCode(401);

            Token token = decodeToken(Authorization);

            // update the associated data !
            try
            {

                List<IoT.Services.Chess> res = new List<IoT.Services.Chess>();

                String query = "SELECT * FROM  DigitalTwins  where $metadata.$model = 'dtmi:com:flexchess:chess;1' and $dtId='" + id + "'";


                Pageable<IoT.Services.Chess> twinResponse = Program.dtClient.Query<IoT.Services.Chess>(query);

                if (twinResponse != null)
                {
                    // Get the digital twin !

                    foreach (IoT.Services.Chess twin in twinResponse)
                    {
                        String subjectAttribute = getSubjectAttribute(twin);

                        // check to authorize access
                        if (subjectAttribute.Equals("") || ((token.location == null || subjectAttribute.Contains(token.location)) &&
                            (token.uri == null || subjectAttribute.Contains(token.uri)) && subjectAttribute.Contains(token.scope + token.aud)))
                        {
                            JsonPatchDocument patch = new JsonPatchDocument();
                            patch.AppendReplace("/version", body.version);
                            patch.AppendReplace("/standard", body.standard);
                            patch.AppendReplace("/locaion", body.location);
                            patch.AppendReplace("/identifier", body.identifier);
                            patch.AppendReplace("/Contents", body.Contents);

                            Response response = Program.dtClient.UpdateDigitalTwin(id, patch);

                            return StatusCode(200);
                        }
                    }
                }

            }
            catch (Exception ex)
            {
                Console.WriteLine(ex.Message.ToString());
                return this.NotFound(ex.Message);

            }


            return StatusCode(200);


        }
    

        // Estimate cycle cost using empirical degradation model
        protected Double cycleCost(Double SocMax, Double SocMin)
        {
            Console.WriteLine("Soc max " + SocMax + " Soc min " + SocMin);
            // This is a placeholder - the EMS adapter overrides this function in the controller
            return 0;
        }

        /// <summary>
        /// Get the current flexibility provision for the specified target
        /// </summary>
        /// <remarks>  </remarks>
        /// <param name="body"></param>
        /// <response code="200">Successfully processed the updates</response>
        /// <response code="400">Bad request</response>
        /// <response code="401">Unauthorized</response>
        /// <response code="500">Internal server error</response>
        [HttpPost]
        [Route("/current")]
        [Route("/ems/1.0.0/current")]
        [Produces("application/json")]
        [Consumes("application/json")]
        [ValidateModelState]
        [SwaggerOperation("currentPost")]
        [SwaggerResponse(statusCode: 200, type: typeof(List<CHESSStatus>), description: "Successfully got the curent flexibility profiles for given target profile")]
        public virtual IActionResult currentPost([FromBody]CHESSStatus body, [FromHeader] String Authorization)
        {


            if (body == null) return BadRequest();

            if (Authorization == null)
                return StatusCode(401);


            List<CHESSStatus> res = new List<CHESSStatus>();


            // This is a placeholder - the EMS Adapter overrides this API Operation 
            
            res.Add(body);

            return Json(res);


        }

        /// <summary>
        /// Get the current flexibility provision for the specified target
        /// </summary>
        /// <remarks>  </remarks>
        /// <response code="200">Successfully processed the updates</response>
        /// <response code="400">Bad request</response>
        /// <response code="401">Unauthorized</response>
        /// <response code="500">Internal server error</response>
        [HttpGet]
        [Route("/current")]
        [Route("/ems/1.0.0/current")]
        [Produces("application/json")]
        [ValidateModelState]
        [SwaggerOperation("currentGet")]
        [SwaggerResponse(statusCode: 200, type: typeof(List<CHESS>), description: "Successfully got the current available flexibility profiles")]
        public virtual IActionResult currentGet([FromQuery] String location, [FromQuery] String recurrence, [FromQuery] String service, [FromHeader] String Authorization)
        {



            if (Authorization == null)
                return StatusCode(401);


            List<CHESSStatus> res = new List<CHESSStatus>();


            // now get latest status values from AAS server

            string result = Get("http://aasserver.default.svc/status", Authorization);

            CHESSStatus[] currentStates = JsonConvert.DeserializeObject<CHESSStatus[]>(result);

                    
            // See the current flexibility provision 
            foreach (CHESSStatus currentState in currentStates)
            {
                if ((currentState.currentStatus == null || currentState.currentStatus.Equals("available")) && (location == null || currentState.location == null || location.ToLower().Equals(currentState.location.ToLower())))
                {

                    foreach (ChessStatus currentStatus in currentState.status)
                    {
                            if (recurrence == null || recurrence.ToLower().Equals(currentStatus.recurrence.ToLower()))
                            if (service == null || service.ToLower().Equals("all") || service.ToLower().Equals(currentStatus.service.ToLower()))
                                
                                res.Add(currentState);
                            

                    }
                }

            }
            
        
            return Json(res);


        }

        /// <summary>
        /// Invoke the optimiser synchronously with specified limits and objectives
        /// </summary>
        /// <remarks> The available options are requested from the local EMS adapter to pass to the optimiser </remarks>
        /// <param name="body"></param>
        /// <response code="200">Successfully processed the updates</response>
        /// <response code="400">Bad request</response>
        /// <response code="422">Unprocessable entity</response>
        /// <response code="401">Unauthorized</response>
        /// <response code="500">Internal server error</response>
        /// <response code="503">Server busy</response>
        [HttpPost]
        [Route("/run")]
        [Route("/opt/1.0.0/run")]
        [Produces("application/json")]
        [Consumes("application/json")]
        [ValidateModelState]
        [SwaggerOperation("runPost")]
        [SwaggerResponse(statusCode: 200, type: typeof(OptimiserOut[]), description: "Successfully executed optimisation")]
        public virtual IActionResult runPost([FromBody]OptimiserIn[] body, [FromHeader] String Authorization) 
        {


                String result = "[";
                // Call the EMS endpoint

                foreach(OptimiserIn option in body)
                    foreach(OptionIn optionIn in option.Options)
                    {
                        string json = Newtonsoft.Json.JsonConvert.SerializeObject(optionIn);
                        Console.WriteLine("EMS request for " + json);
                        String chessstatus =  Post("http://emsadapter.default.svc/current", json, Authorization);
                        CHESSStatus[] css = JsonConvert.DeserializeObject<CHESSStatus[]>(chessstatus);
                        Double[,] costforlevel = new Double[10,2];
                        Double[,] capacityforlevel  = new Double[10,2];
                        Double[,] carbonforlevel = new Double[10,2];
                        Double[,] riskforlevel = new Double[10,2];
                        
                        String costunit = "";
                        String carbonunit = "";
                        Double factor = 1000;
                        
                        foreach (CHESSStatus cs in css)
                        {
                            // see most cost efficient priority levels to choose
                           
                            foreach ( IoT.Services.ChessStatus status in cs.status)
                            if (status.priority < 10)  {
                                Double currentCapacity = Double.Parse(status.capacity);
                                if ( status.cycleCarbonUnit != null) {
                                    carbonunit = status.cycleCarbonUnit.Substring(0,1);
                                    costunit = status.cycleCostUnit.Substring(0,1);
                                    if (!status.cycleCostUnit.ToLower().Contains("k")) factor=1;
                                }
                                
                                if ( status.status.ToLower().Contains("discharge"))
                                {
                                    capacityforlevel[status.priority,0] += currentCapacity;
                                    costforlevel[status.priority,0] += status.cycleCost * currentCapacity  / factor;
                                    carbonforlevel[status.priority,0] += status.cycleCarbon * currentCapacity / factor;
                                    if (status.probability>0)
                                        riskforlevel[status.priority,0] = (riskforlevel[status.priority,0] + status.probability)/2;
                                } else 
                                {
                                    capacityforlevel[status.priority,1] += currentCapacity;
                                    costforlevel[status.priority,1] += status.cycleCost * currentCapacity / factor;
                                    carbonforlevel[status.priority,1] += status.cycleCarbon * currentCapacity / factor;
                                    if (status.probability>0)
                                        riskforlevel[status.priority,1] = (riskforlevel[status.priority,1] + status.probability)/2;
                                }
                                
                            }
                        }
                        String costin = "\"name\":\"costin\", \"unit\":\"" + costunit + "\", \"value\":[";
                        String carbonin = "\"name\":\"carbonin\", \"unit\":\"" + carbonunit + "\", \"value\":[";
                        String capacityin = "\"name\":\"capacityin\", \"unit\":\"Wh\", \"value\":[";
                        String riskin = "\"name\":\"riskin\", \"unit\":\"\", \"value\":[";

                        for (int level =0; level<10; level++)
                        {
                                costin += costforlevel[level,1].ToString() + ",";
                                carbonin += carbonforlevel[level,1].ToString() + ",";
                                capacityin += capacityforlevel[level,1].ToString() + ",";
                                riskin += riskforlevel[level,1].ToString() + ",";
                        }
                        String costout = "\"name\":\"costout\", \"unit\":\"" + costunit + "\", \"value\":[";
                        String carbonout = "\"name\":\"carbonout\", \"unit\":\"" + carbonunit + "\", \"value\":[";
                        String capacityout = "\"name\":\"capacityout\", \"unit\":\"Wh\", \"value\":[";
                        String riskout = "\"name\":\"riskout\", \"unit\":\"\", \"value\":[";

                        for (int level =0; level<10; level++)
                         {
                                costout += costforlevel[level,0].ToString() + ",";
                                carbonout += carbonforlevel[level,0].ToString() + ",";
                                capacityout += capacityforlevel[level,0].ToString() + ",";
                                riskout += riskforlevel[level,0].ToString() + ",";
                         }

                        result += "{\"Objective\":\"" + optionIn.objective + "\", \"Option\":\"" + optionIn.option + "\", \"KPI\":[{" + costin.Trim(',') + "]}, {"+ carbonin.Trim(',')+"]}, {"+ capacityin.Trim(',')+"]}, {"+ riskin.Trim(',')+"]}, {" + costout.Trim(',') + "]}, {"+ carbonout.Trim(',')+"]}, {"+ capacityout.Trim(',')+"]},{"+ riskout.Trim(',')+"]}], \"CHESS\":" + chessstatus + "},";
                    }

                // todo - aggregate the input schedules and pass to the optimier

                Console.WriteLine("Result  " + result);

                return Json(JsonConvert.DeserializeObject(result.Trim(',')+"]"));
        }

        // One resource (a single asset's charge or discharge window, priced per Wh) that the
        // day-ahead scheduler can allocate to specific periods of the day.
        private class FlexResource
        {
            public String ChessId;
            public IoT.Services.ChessStatus Entry;
            public Boolean IsDischarge;
            // Curtailment reduces import the same way discharge does (IsDischarge is true for
            // both), but it's a one-way demand cut with no storage behind it - no SOC trajectory,
            // no recharge obligation, and (see RunAllocationPass) no exclusivity with charging in
            // the same period. Distinguishes it from genuine discharge wherever that physical
            // difference actually matters, while still letting both compete on cost together for
            // which one covers a given deficit or arbitrage opportunity first.
            public Boolean IsCurtailment;
            public Double Remaining;
            public Double Capacity;
            public Double CostPerWh;
            public Double Used;
            public Double PowerMax;
            // This resource's reading of the asset's SOC right now (period 0): the energy
            // currently stored (for a discharge resource) or the current headroom (for a charge
            // resource) - stored + headroom always equal the asset's own capacityMax. Used only to
            // seed that asset's whole-day storage trajectory in RunAllocationPass (see
            // storageByAsset there), not as a standing per-resource cap - the trajectory, not this
            // field, is what actually bounds how much can be discharged/charged in any given
            // period as the schedule charges and discharges the asset over the day.
            // PositiveInfinity (the default) means "no SOC reading" - e.g. for EFDM-sourced or
            // curtailment resources, which aren't physical energy storage with a SOC at all - and
            // leaves that asset's resources untracked by the trajectory (see storageByAsset).
            public Double InitialWh = Double.PositiveInfinity;
            // Period range (inclusive) within which this resource may be allocated - defaults to
            // the whole horizon. Used by the EFDM-sourced day-ahead endpoint to honour a Flexible
            // Load's validity window; unused (i.e. always the full horizon) for EMS-sourced resources.
            public Int32 EligibleStart = 0;
            public Int32 EligibleEnd = Int32.MaxValue;
            public List<(Int32 Period, Double Wh)> Allocations = new List<(Int32, Double)>();
        }

        // Normalise a ChessStatus entry's cycleCost (currency/kWh, from the degradation-cost
        // model in the EMS adapter's /current) into currency per Wh, using the same unit
        // scaling already applied when /run aggregates these values into KPIs.
        private Double CostPerWh(IoT.Services.ChessStatus entry)
        {
            Double factor = 1000;
            if (entry.cycleCostUnit != null && !entry.cycleCostUnit.ToLower().Contains("k"))
                factor = 1;
            return entry.cycleCost / factor;
        }

        // Which calendar day (0 = the day `anchorHour` itself falls on, 1 = the next day, ...) a
        // given period's own start instant falls on - used to detect when a window would
        // otherwise straddle a midnight it doesn't actually land on cleanly, since `anchorHour` is
        // the exact current time (fractional hour, not rounded to a period boundary), so period
        // boundaries essentially never coincide exactly with a multiple of 24.
        private Int32 DayIndex(Double anchorHour, Int32 period, Double periodHours) =>
            (Int32)Math.Floor((anchorHour + period * periodHours) / 24.0);

        // Build a single schedule window covering periods [startPeriod, endPeriod] (inclusive)
        // for the given resource template, carrying the resource's cost/carbon metadata.
        // `anchorHour` is the hour-of-day (0-24) that period 0 corresponds to (see
        // DayAheadRequest.PlanStart) - periods are no longer assumed to start at midnight, so
        // start/endtime are computed relative to it and wrapped back into a plain "HH:mm"
        // time-of-day, same wire format as always. BuildSchedules below never hands this a period
        // range that itself crosses a day boundary (it splits those into separate calls - see
        // there), so a window either starts/ends on "today" (computed normally, relative to the
        // exact anchor instant) or, only immediately after such a split, genuinely starts at a
        // later day's midnight or runs to the end of its own day - expressed as "00:00"/"23:59"
        // respectively rather than whatever fractional instant the raw arithmetic would otherwise
        // give, since days past the first no longer have a meaningful "exact current time" to
        // anchor to.
        // Shared by BuildWindow and MergeSequentialWindows: the wall-clock start/end hour for a
        // [startPeriod, endPeriod] range, with the same day-boundary special-casing either way -
        // factored out so a merge of two separately-built windows is computed from their combined
        // *period* range (unambiguous) rather than re-deriving it from their already-formatted
        // "HH:mm" strings (ambiguous - "17:18" alone can't tell today from 22 hours from now).
        private (Double StartHour, Double EndHour) ComputeWindowHours(Int32 startPeriod, Int32 endPeriod, Double periodHours, Double anchorHour)
        {
            Double spanHours = (endPeriod + 1 - startPeriod) * periodHours;
            if (spanHours >= 24)
            {
                // A window spanning the full horizon wraps all the way back around to its own
                // start - represent that the same way the old midnight-anchored code represented
                // "runs to the end of the day": one minute before it started, rather than a
                // zero-width window.
                Double startHour = Wrap24(anchorHour + startPeriod * periodHours);
                return (startHour, Wrap24(startHour - 1.0 / 60.0));
            }
            Boolean startsNewDay = startPeriod > 0
                && DayIndex(anchorHour, startPeriod, periodHours) > DayIndex(anchorHour, startPeriod - 1, periodHours);
            Boolean endsBeforeNewDay =
                DayIndex(anchorHour, endPeriod + 1, periodHours) > DayIndex(anchorHour, endPeriod, periodHours);
            return (
                startsNewDay ? 0 : Wrap24(anchorHour + startPeriod * periodHours),
                endsBeforeNewDay ? 24 - 1.0 / 60.0 : Wrap24(anchorHour + (endPeriod + 1) * periodHours));
        }

        private IoT.Services.ChessStatus BuildWindow(IoT.Services.ChessStatus template, Int32 startPeriod, Int32 endPeriod, Double wh, Double periodHours, String recurrence, Double anchorHour)
        {
            (Double startHour, Double endHour) = ComputeWindowHours(startPeriod, endPeriod, periodHours, anchorHour);
            return new IoT.Services.ChessStatus
            {
                status = template.status,
                service = template.service,
                starttime = FormatHour(startHour),
                endtime = FormatHour(endHour),
                capacity = wh.ToString(),
                capacityMax = template.capacityMax,
                recurrence = recurrence,
                priority = template.priority,
                efficiency = template.efficiency,
                cycleCost = template.cycleCost,
                cycleCarbon = template.cycleCarbon,
                cycleCostUnit = template.cycleCostUnit,
                cycleCarbonUnit = template.cycleCarbonUnit,
                probability = template.probability,
                powerMax = template.powerMax
            };
        }

        private Double Wrap24(Double hour)
        {
            Double wrapped = hour % 24;
            return wrapped < 0 ? wrapped + 24 : wrapped;
        }

        private String FormatHour(Double hour)
        {
            Int32 hh = (Int32)hour;
            Int32 mm = (Int32)Math.Round((hour - hh) * 60);
            if (mm == 60) { mm = 0; hh += 1; }
            hh = ((hh % 24) + 24) % 24;
            return hh.ToString("00") + ":" + mm.ToString("00");
        }

        // Parses a "HH:mm" (or "HH:mm:ss") ChessStatus starttime/endtime into a fractional
        // hour-of-day (0-24) - these daily-recurring windows carry no date of their own, so this
        // is always compared against a UTC clock, never local server time.
        private Double ParseHourOfDay(String hhmm)
        {
            if (String.IsNullOrEmpty(hhmm)) return 0;
            String[] parts = hhmm.Split(':');
            if (parts.Length < 2 || !Int32.TryParse(parts[0], out Int32 hh) || !Int32.TryParse(parts[1], out Int32 mm)) return 0;
            return hh + mm / 60.0;
        }

        // Shave every period where forecast demand exceeds the limit using the cheapest eligible
        // discharge resource first, then replenish the energy used during the cheapest-tariff
        // periods that still have headroom under the limit, using the cheapest eligible charge
        // resource first. Mutates each resource's Remaining/Used/Allocations in place so the
        // caller can turn them into a concrete per-asset schedule afterwards.
        //
        // By default (balanceAssets = false), only the aggregate total discharged is guaranteed to
        // be recharged - it doesn't matter which asset's charge capacity supplies it, so one
        // asset's battery can end the day net-discharged so long as some other asset's capacity
        // made up the difference. When balanceAssets is true, each asset's charge resources only
        // ever recharge that same asset's own discharge, and its discharge usage is iteratively
        // capped (see BalancedDischargeCap below) until every asset's net charge and net discharge
        // over the day come out exactly equal - treating it as daily storage (same SOC at the end
        // of the day as the start), rather than a net producer or consumer of energy, which is the
        // whole point of turning this option on. This applies to SOC-tracked assets too: their own
        // trajectory (see RunAllocationPass) still governs what's physically possible in any given
        // period, but with balanceAssets on, their day-total charge and discharge are additionally
        // pushed toward equality here, same as a non-SOC asset.
        private (Double[] GridImport, Double[] Unserved, Double TotalCost, Double BaselineCost, Double ToReplenish) AllocateDayAhead(
            Double[] demand, Double[] tariff, Double periodHours, Double limit,
            List<FlexResource> dischargeResources, List<FlexResource> chargeResources,
            List<FlexResource> curtailResources, Boolean balanceAssets = false)
        {
            if (!balanceAssets)
                return RunAllocationPass(demand, tariff, periodHours, limit, dischargeResources, chargeResources, curtailResources, null);

            // Capping each asset's discharge at min(its own discharge capacity, its own charge
            // capacity) isn't sufficient on its own - limited grid headroom in cheap-tariff periods
            // can leave some of that capacity practically unreachable, so even a capacity-respecting
            // discharge can still end the day short of fully recharged. So: run a pass, see how much
            // each asset actually managed to recharge, and if any asset fell short, tighten its cap
            // down to exactly that achieved amount and try again. Tightening one asset's cap only
            // frees up headroom for others (never takes any away), so no asset's achievable recharge
            // can get worse between iterations - this converges (bounded below by zero, and bounded
            // in practice by the finite number of period/resource combinations that can bind).
            // An asset with discharge capacity but no charge resources at all (or vice versa) has
            // nothing to balance against - capping it at min(X, 0) = 0 would silently drop a
            // perfectly available, one-directional asset from consideration entirely. So only
            // bidirectional assets get capped here; a one-directional asset's discharge is left
            // uncapped by the balance mechanism (PositiveInfinity), same as if it weren't balanced.
            Dictionary<String, Double> dischargeCapByAsset = dischargeResources
                .GroupBy(r => r.ChessId ?? "").ToDictionary(g => g.Key, g => g.Sum(r => r.Capacity));
            Dictionary<String, Double> chargeCapByAsset = chargeResources
                .GroupBy(r => r.ChessId ?? "").ToDictionary(g => g.Key, g => g.Sum(r => r.Capacity));
            Dictionary<String, Double> cap = dischargeCapByAsset.ToDictionary(
                kv => kv.Key,
                kv => chargeCapByAsset.TryGetValue(kv.Key, out Double chargeCap) ? Math.Min(kv.Value, chargeCap) : Double.PositiveInfinity);

            const Double epsilonWh = 0.01;
            var pass = RunAllocationPass(demand, tariff, periodHours, limit, dischargeResources, chargeResources, curtailResources, cap);
            for (Int32 iteration = 0; iteration < 20; iteration++)
            {
                Dictionary<String, Double> usedDischargeByAsset = dischargeResources
                    .GroupBy(r => r.ChessId ?? "").ToDictionary(g => g.Key, g => g.Sum(r => r.Used));
                Dictionary<String, Double> usedChargeByAsset = chargeResources
                    .GroupBy(r => r.ChessId ?? "").ToDictionary(g => g.Key, g => g.Sum(r => r.Used));

                Boolean anyShortfall = false;
                foreach (String assetId in usedDischargeByAsset.Keys)
                {
                    // No charge capability at all - balance is inapplicable (see cap's
                    // construction above), so leave it uncapped rather than let a "shortfall" of
                    // exactly its own full discharge (it has nowhere to recharge it) tighten the
                    // cap back down to zero on the next iteration.
                    if (!chargeCapByAsset.ContainsKey(assetId)) continue;
                    Double usedCharge = usedChargeByAsset.TryGetValue(assetId, out Double uc) ? uc : 0;
                    if (usedDischargeByAsset[assetId] - usedCharge > epsilonWh)
                    {
                        cap[assetId] = usedCharge;
                        anyShortfall = true;
                    }
                }
                if (!anyShortfall) break;

                foreach (FlexResource r in dischargeResources) { r.Remaining = r.Capacity; r.Used = 0; r.Allocations = new List<(Int32, Double)>(); }
                foreach (FlexResource r in chargeResources) { r.Remaining = r.Capacity; r.Used = 0; r.Allocations = new List<(Int32, Double)>(); }
                foreach (FlexResource r in curtailResources) { r.Remaining = r.Capacity; r.Used = 0; r.Allocations = new List<(Int32, Double)>(); }
                pass = RunAllocationPass(demand, tariff, periodHours, limit, dischargeResources, chargeResources, curtailResources, cap);
            }

            return pass;
        }

        // Caps a single period's incremental allocation to a resource so the energy already
        // committed to it *in that same period* plus this new amount never implies a power
        // draw/injection above the asset's own powerMax (W) rating - a constraint on rate,
        // independent of (and tighter in a single period than) its total energy capacity. A
        // resource can gather more than one allocation for the same period across the shave and
        // arbitrage phases below, so this re-sums whatever's already been recorded for period t
        // rather than assuming at most one prior allocation. PowerMax <= 0 (i.e. not supplied -
        // also C#'s default for an unset Double field) is treated as unconstrained.
        private Double PowerHeadroomWh(FlexResource r, Int32 t, Double periodHours)
        {
            if (r.PowerMax <= 0) return Double.PositiveInfinity;
            Double usedThisPeriod = 0;
            foreach (var a in r.Allocations) if (a.Period == t) usedThisPeriod += a.Wh;
            return Math.Max(0, r.PowerMax * periodHours - usedThisPeriod);
        }

        // A single shave-then-replenish-then-curtail pass. `perAssetDischargeCap` is null for the
        // default (unbalanced) aggregate-pool behaviour; otherwise it caps each asset's discharge
        // usage and its charge resources only ever recharge that same asset's own discharge. The
        // cap dictionary itself is read-only here (a working copy is decremented instead) so the
        // same instance can be reused, and re-inspected, across repeated calls by the balancing
        // loop above. Curtailment resources are unaffected by balancing - they're a last-resort,
        // one-way demand reduction, not energy storage with a recharge obligation.
        private (Double[] GridImport, Double[] Unserved, Double TotalCost, Double BaselineCost, Double ToReplenish) RunAllocationPass(
            Double[] demand, Double[] tariff, Double periodHours, Double limit,
            List<FlexResource> dischargeResources, List<FlexResource> chargeResources, List<FlexResource> curtailResources,
            Dictionary<String, Double> perAssetDischargeCap)
        {
            Boolean balanced = perAssetDischargeCap != null;
            Dictionary<String, Double> remainingBalancedDischargeCap = balanced
                ? new Dictionary<String, Double>(perAssetDischargeCap)
                : null;

            Int32 periods = demand.Length;
            Double[] gridImport = new Double[periods];
            Double[] unserved = new Double[periods];
            Double[] chargedThisPeriod = new Double[periods];
            Double totalCost = 0;
            Double baselineCost = 0;

            // A period where any asset discharges can never also have another (or the same) asset
            // charging - one asset drawing from the grid while another feeds into it in the same
            // period isn't a sensible fleet schedule, even though each move is individually
            // profitable. Discharge (shave, then arbitrage) always runs before charge/replenish
            // below, so recording it here and checking it there is enough to keep the two phases
            // mutually exclusive per period.
            Boolean[] dischargedThisPeriod = new Boolean[periods];

            // Per-asset SOC trajectory: how much energy each SOC-tracked asset's battery holds at
            // every period, starting from its real SOC right now (InitialWh, seeded below) and
            // moving as this pass's own charge/discharge decisions draw it down or top it back up
            // - bounded between empty (0) and that asset's own nameplate capacity at every single
            // period, not just now. That's what makes "discharge now, recharge later, discharge
            // again" a sequence of bounded swings around actual physical storage rather than one
            // flat allowance for the whole day: discharging at period t draws the trajectory down
            // from t to the end of the day (until a later charge tops it back up from whichever
            // period that charge lands in onward), and charging does the mirror image. An asset
            // with no SOC reading (InitialWh is PositiveInfinity on all its resources) is left out
            // of this dictionary entirely, so its resources fall back to being governed only by
            // Remaining/Capacity, same as a resource with no SOC concept at all (EFDM-sourced
            // loads, curtailment).
            Dictionary<String, Double[]> storageByAsset = new Dictionary<String, Double[]>();
            Dictionary<String, Double> capacityByAsset = new Dictionary<String, Double>();
            foreach (var assetGroup in dischargeResources.Concat(chargeResources).GroupBy(r => r.ChessId ?? ""))
            {
                FlexResource withSoc = assetGroup.FirstOrDefault(r => !Double.IsPositiveInfinity(r.InitialWh));
                if (withSoc == null) continue;
                Double initialStoredWh = withSoc.IsDischarge ? withSoc.InitialWh : withSoc.Capacity - withSoc.InitialWh;
                storageByAsset[assetGroup.Key] = Enumerable.Repeat(initialStoredWh, periods).ToArray();
                capacityByAsset[assetGroup.Key] = withSoc.Capacity;
            }

            // How much more this asset's trajectory can absorb discharging/charging at period t
            // without, respectively, running empty or overflowing at t or at any later period that
            // hasn't yet been topped back up/drawn back down in the opposite direction.
            Double MaxDischargeWh(FlexResource r, Int32 t)
            {
                if (!storageByAsset.TryGetValue(r.ChessId ?? "", out Double[] trajectory)) return Double.PositiveInfinity;
                Double min = Double.PositiveInfinity;
                for (Int32 tt = t; tt < periods; tt++) min = Math.Min(min, trajectory[tt]);
                return Math.Max(0, min);
            }
            Double MaxChargeWh(FlexResource r, Int32 t)
            {
                if (!storageByAsset.TryGetValue(r.ChessId ?? "", out Double[] trajectory)) return Double.PositiveInfinity;
                Double max = Double.NegativeInfinity;
                for (Int32 tt = t; tt < periods; tt++) max = Math.Max(max, trajectory[tt]);
                return Math.Max(0, capacityByAsset[r.ChessId ?? ""] - max);
            }
            // The authoritative hard limit on an SOC-tracked asset's physical state of charge.
            // Every call site below computes its own `use` via Math.Min(..., MaxDischargeWh(...))
            // or Math.Min(..., MaxChargeWh(...)) first, so in normal operation this clamp is a
            // no-op - but it's the one place that actually commits a change to the trajectory, so
            // it re-clamps `use` to what the trajectory can still absorb right here and returns
            // the amount actually applied, rather than trusting the caller's own arithmetic.
            // Callers must use the returned value (not their original `use`) for every other piece
            // of bookkeeping (Remaining, Used, Allocations, gridImport, cost) - that's what makes
            // this a genuine hard limit rather than an advisory one a future call site could
            // accidentally skip: nothing downstream can ever reflect more energy than this
            // function actually allowed onto (or off) the trajectory, regardless of what `use` the
            // caller asked for.
            Double ApplyToTrajectory(FlexResource r, Int32 t, Double use)
            {
                if (!storageByAsset.TryGetValue(r.ChessId ?? "", out Double[] trajectory)) return use;
                Double clampedUse = Math.Max(0, Math.Min(use, r.IsDischarge ? MaxDischargeWh(r, t) : MaxChargeWh(r, t)));
                Double signedUse = r.IsDischarge ? -clampedUse : clampedUse;
                for (Int32 tt = t; tt < periods; tt++) trajectory[tt] += signedUse;
                return clampedUse;
            }
            Boolean HasSoc(FlexResource r) => storageByAsset.ContainsKey(r.ChessId ?? "");

            // Discharge and curtailment both reduce grid import, so both compete for the same
            // deficit (shave) and the same arbitrage opportunity on equal footing, cheapest first
            // - "which type of resource" shouldn't determine priority, only cost should. Without
            // this, shave only ever looked at dischargeResources, so for every period with a
            // genuine deficit it reached straight for the (usually pricier) battery first,
            // regardless of whether free curtailment capacity could have covered the exact same
            // deficit for nothing - curtailment only got a look-in afterwards, once the battery
            // (and the grid-import accounting) had already claimed whatever it could. Re-sorted
            // once here since the two lists are independently cost-sorted already.
            List<FlexResource> deficitResources = dischargeResources.Concat(curtailResources).OrderBy(r => r.CostPerWh).ToList();

            // Establishes the baseline (no flexibility at all) cost/import once - pure function of
            // demand/tariff, unaffected by anything below - and seeds gridImport at that baseline
            // so the shave and arbitrage phases inside the cycle loop can both draw it down by the
            // same incremental "subtract the cost of what's no longer imported, add the cost of
            // the resource that replaced it" pattern, rather than shave computing its own
            // standalone importWh/unserved the way it used to.
            for (Int32 t = 0; t < periods; t++)
            {
                Double baselineWh = demand[t] * periodHours;
                baselineCost += tariff[t] / 1000.0 * baselineWh;
                gridImport[t] = baselineWh;
                totalCost += tariff[t] / 1000.0 * baselineWh;
            }

            // Shave, arbitrage discharge, curtailment arbitrage, and replenish/charge below all
            // act on whatever the CURRENT trajectory happens to be - a charge in one cycle can
            // free up (or create) new discharge headroom for a later cycle (including for shave's
            // own hard-constraint deficit, not just arbitrage's profit-seeking one), and a
            // discharge can likewise free up new charge headroom, so a single pass through all
            // four only ever finds "one cycle" of charge/discharge. Repeating them together until
            // a cycle makes no further allocation (or a generous iteration cap) lets the allocator
            // discover genuine multi-cycle use of an asset's capacity within the day - e.g. charge
            // overnight, discharge the morning peak, charge again midday, discharge the evening
            // peak - rather than stopping after the first pair, and lets a sufficiently large
            // deficit draw on more of an asset's capacity than its starting SOC alone would allow,
            // same as a profit-seeking discharge already can.
            const Double cycleEpsilonWh = 1e-6;
            Boolean anyAllocatedThisCycle = true;
            Double finalToReplenish = 0;
            for (Int32 cycle = 0; cycle < periods && anyAllocatedThisCycle; cycle++)
            {
                anyAllocatedThisCycle = false;

                // Shave: cover genuine deficit (demand over the limit) using the cheapest eligible
                // resource first - discharge or curtailment, whichever is actually cheaper - a
                // hard constraint (the limit must not be exceeded if at all avoidable), not a cost
                // decision, so it runs regardless of tariff and ignores CostPerWh for the
                // *decision* of whether to act, only for ordering which resource goes first.
                // Excludes any period a previous cycle already charged in, same reasoning as
                // arbitrage's own guard just below.
                foreach (Int32 t in Enumerable.Range(0, periods).Where(tt => chargedThisPeriod[tt] <= 0))
                {
                    Double deficitWh = Math.Max(0, gridImport[t] - limit * periodHours);
                    foreach (FlexResource r in deficitResources)
                    {
                        if (deficitWh <= 0) break;
                        if (r.Remaining <= 0 || t < r.EligibleStart || t > r.EligibleEnd) continue;
                        Double use = Math.Min(deficitWh, r.Remaining);
                        use = Math.Min(use, PowerHeadroomWh(r, t, periodHours));
                        use = Math.Min(use, MaxDischargeWh(r, t));
                        if (use <= 0) continue;
                        if (balanced && !r.IsCurtailment)
                        {
                            Double cap = remainingBalancedDischargeCap.TryGetValue(r.ChessId ?? "", out Double c) ? c : 0;
                            use = Math.Min(use, cap);
                            if (use <= 0) continue;
                        }
                        use = ApplyToTrajectory(r, t, use);
                        if (use <= 0) continue;
                        r.Remaining -= use;
                        r.Used += use;
                        r.Allocations.Add((t, use));
                        deficitWh -= use;
                        gridImport[t] -= use;
                        totalCost -= tariff[t] / 1000.0 * use;
                        totalCost += use * r.CostPerWh;
                        if (!r.IsCurtailment) dischargedThisPeriod[t] = true;
                        if (balanced && !r.IsCurtailment) remainingBalancedDischargeCap[r.ChessId ?? ""] -= use;
                        if (use > cycleEpsilonWh) anyAllocatedThisCycle = true;
                    }
                }

                // Arbitrage: the shave above only covers genuine deficit (demand over the limit) -
                // but any period where demand is already under the limit, or a deficit period
                // already shaved down to it, can still have import displaced further whenever a
                // resource (discharge or curtailment - whichever is cheaper) is cheaper than that
                // period's tariff (currency/kWh, or gCO2/kWh for "Minimise carbon" - the comparison
                // holds either way). That's a real saving beyond what the hard limit strictly
                // requires, so it's always worth taking. Process periods priciest-tariff-first
                // (maximise savings per Wh of scarce resource) and resources cheapest-first (as
                // elsewhere) - deficitResources is already sorted ascending by CostPerWh, so once
                // one resource isn't profitable in a period, no later (pricier) one will be either,
                // regardless of type. A period a previous cycle already charged in is off-limits to
                // discharge (chargedThisPeriod persists across cycles, same as dischargedThisPeriod
                // does for the replenish side below - a later cycle rediscovering that same period
                // as a discharge opportunity would mean buying and immediately selling back the
                // same hour's energy, never a sensible outcome) but not to curtailment, which has
                // no such conflict with charging.
                foreach (Int32 t in Enumerable.Range(0, periods).OrderByDescending(tt => tariff[tt]))
                {
                    foreach (FlexResource r in deficitResources)
                    {
                        if (gridImport[t] <= 0) break;
                        if (!r.IsCurtailment && chargedThisPeriod[t] > 0) continue;
                        if (r.Remaining <= 0 || t < r.EligibleStart || t > r.EligibleEnd) continue;
                        if (r.CostPerWh >= tariff[t] / 1000.0) break;
                        Double use = Math.Min(gridImport[t], r.Remaining);
                        use = Math.Min(use, PowerHeadroomWh(r, t, periodHours));
                        use = Math.Min(use, MaxDischargeWh(r, t));
                        if (use <= 0) continue;
                        if (balanced && !r.IsCurtailment)
                        {
                            Double cap = remainingBalancedDischargeCap.TryGetValue(r.ChessId ?? "", out Double c) ? c : 0;
                            use = Math.Min(use, cap);
                            if (use <= 0) continue;
                        }
                        use = ApplyToTrajectory(r, t, use);
                        if (use <= 0) continue;
                        r.Remaining -= use;
                        r.Used += use;
                        r.Allocations.Add((t, use));
                        gridImport[t] -= use;
                        totalCost -= tariff[t] / 1000.0 * use;
                        totalCost += use * r.CostPerWh;
                        if (!r.IsCurtailment) dischargedThisPeriod[t] = true;
                        if (balanced && !r.IsCurtailment) remainingBalancedDischargeCap[r.ChessId ?? ""] -= use;
                        if (use > cycleEpsilonWh) anyAllocatedThisCycle = true;
                    }
                }

                // The "replenish obligation" bookkeeping below (remainingToReplenishByAsset/
                // toReplenish) is what gives "balanceAssets" its meaning: without it, a SOC-tracked
                // asset's day-total charge and discharge are only ever bounded by its own
                // trajectory (never below empty, never above full), with no requirement that the
                // two end up equal - so a cost-driven schedule is free to end the day
                // net-discharged or net-charged relative to where it started, i.e. treating the
                // asset as a net producer or consumer of energy for the day rather than daily
                // storage. That's fine, and is exactly what happens when balanceAssets is off.
                // When it's on, SOC-tracked resources join this pool too, so their day-total charge
                // is additionally capped at their day-total discharge (and - via AllocateDayAhead's
                // iterative tightening - pushed up to match it exactly), on top of (not instead of)
                // their own trajectory. Recomputed fresh every cycle from each asset's current
                // cumulative discharge minus charge (both grow across cycles), rather than
                // decremented once up front, so a later cycle's new discharge correctly reopens an
                // obligation that an earlier cycle's charge had already satisfied.
                //
                // Non-balanced: a single shared pool - any charge resource may repay any asset's
                // discharge, SOC-tracked or not. Balanced: one pool per asset, seeded with exactly
                // what that asset used above, so its own charge resources can only ever recharge
                // its own discharge. There is no separate chronological "charge can't happen before
                // its own discharge that same day" check: plenty of real templates (e.g. a battery
                // that charges overnight then discharges at the morning and evening peaks)
                // legitimately charge before they discharge, and a per-period ordering check would
                // zero those out entirely.
                Dictionary<String, Double> dischargeUsedByAsset = dischargeResources
                    .GroupBy(r => r.ChessId ?? "").ToDictionary(g => g.Key, g => g.Sum(r => r.Used));
                Dictionary<String, Double> chargeUsedByAsset = chargeResources
                    .GroupBy(r => r.ChessId ?? "").ToDictionary(g => g.Key, g => g.Sum(r => r.Used));
                Dictionary<String, Double> remainingToReplenishByAsset = balanced
                    ? dischargeUsedByAsset.ToDictionary(
                        kv => kv.Key,
                        kv => Math.Max(0, kv.Value - (chargeUsedByAsset.TryGetValue(kv.Key, out Double cu) ? cu : 0)))
                    : null;
                Double toReplenish = balanced
                    ? remainingToReplenishByAsset.Values.Sum()
                    : Math.Max(0,
                        dischargeResources.Where(r => !HasSoc(r)).Sum(r => r.Used)
                        - chargeResources.Where(r => !HasSoc(r)).Sum(r => r.Used));

                IEnumerable<Int32> cheapestPeriodsFirst = Enumerable.Range(0, periods)
                    .Where(t => demand[t] < limit && !dischargedThisPeriod[t])
                    .OrderBy(t => tariff[t]);

                foreach (Int32 t in cheapestPeriodsFirst)
                {
                    Double headroomWh = (limit - demand[t]) * periodHours - chargedThisPeriod[t];

                    // SOC-tracked resources charge purely against their own asset's trajectory when
                    // unbalanced - no replenish obligation, no competing with (or counting against)
                    // any other asset's pool, since each asset's own trajectory already keeps it
                    // physically isolated. When balanced, they go through pass 1/2 below instead,
                    // same as any other resource, so their day-total charge gets pushed toward
                    // their day-total discharge too.
                    if (!balanced)
                    {
                        foreach (FlexResource r in chargeResources)
                        {
                            if (headroomWh <= 0) break;
                            if (!HasSoc(r)) continue;
                            if (r.Remaining <= 0 || t < r.EligibleStart || t > r.EligibleEnd) continue;
                            Double use = new[] { headroomWh, r.Remaining, PowerHeadroomWh(r, t, periodHours), MaxChargeWh(r, t) }.Min();
                            if (use <= 0) continue;
                            use = ApplyToTrajectory(r, t, use);
                            if (use <= 0) continue;
                            r.Remaining -= use;
                            r.Used += use;
                            r.Allocations.Add((t, use));
                            headroomWh -= use;
                            chargedThisPeriod[t] += use;
                            gridImport[t] += use;
                            totalCost += use * r.CostPerWh;
                            totalCost += tariff[t] / 1000.0 * use;
                            if (use > cycleEpsilonWh) anyAllocatedThisCycle = true;
                        }
                    }

                    // Pass 1: resources actually repaying a tracked balanced asset's own discharge
                    // (or, when unbalanced, any non-SOC charge resource against the single shared
                    // pool - SOC ones are handled above instead) - capped by that asset's (or the
                    // fleet's) own remaining target, so a charge-only asset in pass 2 can never
                    // crowd out an asset that's still trying to recharge what it discharged.
                    // MaxChargeWh still applies here for a SOC-tracked resource (a no-op
                    // PositiveInfinity for everyone else) - the replenish obligation is an
                    // additional cap, not a replacement for the trajectory.
                    foreach (FlexResource r in chargeResources)
                    {
                        if (toReplenish <= 0 || headroomWh <= 0) break;
                        if (!balanced && HasSoc(r)) continue; // handled above instead
                        if (r.Remaining <= 0 || t < r.EligibleStart || t > r.EligibleEnd) continue;
                        if (balanced && !remainingToReplenishByAsset.ContainsKey(r.ChessId ?? "")) continue; // handled in pass 2
                        Double assetCap = balanced ? remainingToReplenishByAsset[r.ChessId ?? ""] : toReplenish;
                        Double use = new[] { headroomWh, r.Remaining, toReplenish, assetCap, PowerHeadroomWh(r, t, periodHours), MaxChargeWh(r, t) }.Min();
                        if (use <= 0) continue;
                        use = ApplyToTrajectory(r, t, use);
                        if (use <= 0) continue;
                        r.Remaining -= use;
                        r.Used += use;
                        r.Allocations.Add((t, use));
                        headroomWh -= use;
                        toReplenish -= use;
                        if (balanced) remainingToReplenishByAsset[r.ChessId ?? ""] -= use;
                        chargedThisPeriod[t] += use;
                        gridImport[t] += use;
                        totalCost += use * r.CostPerWh;
                        totalCost += tariff[t] / 1000.0 * use;
                        if (use > cycleEpsilonWh) anyAllocatedThisCycle = true;
                    }

                    // Pass 2 (balanced only): charge-only assets (SOC-tracked or not) - nothing of
                    // their own to repay, so let them use whatever headroom the tracked assets
                    // above didn't need, same as they'd use unbalanced, without competing against
                    // (or counting against) anyone else's recharge target.
                    if (balanced)
                    {
                        foreach (FlexResource r in chargeResources)
                        {
                            if (headroomWh <= 0) break;
                            if (r.Remaining <= 0 || t < r.EligibleStart || t > r.EligibleEnd) continue;
                            if (remainingToReplenishByAsset.ContainsKey(r.ChessId ?? "")) continue; // handled in pass 1
                            Double use = new[] { headroomWh, r.Remaining, PowerHeadroomWh(r, t, periodHours), MaxChargeWh(r, t) }.Min();
                            if (use <= 0) continue;
                            use = ApplyToTrajectory(r, t, use);
                            if (use <= 0) continue;
                            r.Remaining -= use;
                            r.Used += use;
                            r.Allocations.Add((t, use));
                            headroomWh -= use;
                            chargedThisPeriod[t] += use;
                            gridImport[t] += use;
                            totalCost += use * r.CostPerWh;
                            totalCost += tariff[t] / 1000.0 * use;
                            if (use > cycleEpsilonWh) anyAllocatedThisCycle = true;
                        }
                    }
                }

                finalToReplenish = toReplenish;
            }

            for (Int32 t = 0; t < periods; t++) unserved[t] = Math.Max(0, gridImport[t] - limit * periodHours);

            // Last resort: shave above already tries curtailment alongside discharge for every
            // genuine deficit (see deficitResources), so this should rarely find anything left to
            // do - it exists for whatever's still unserved despite that, bringing in curtailment
            // capacity regardless of cost (cheapest first) since the alternative is leaving it
            // unserved entirely. No storage behind it, so there's nothing to recharge afterwards
            // and it's independent of the balance logic above.
            foreach (FlexResource r in curtailResources)
            {
                for (Int32 t = 0; t < periods; t++)
                {
                    if (unserved[t] <= 0) continue;
                    if (r.Remaining <= 0 || t < r.EligibleStart || t > r.EligibleEnd) continue;
                    Double use = Math.Min(unserved[t], r.Remaining);
                    use = Math.Min(use, PowerHeadroomWh(r, t, periodHours));
                    if (use <= 0) continue;
                    r.Remaining -= use;
                    r.Used += use;
                    r.Allocations.Add((t, use));
                    gridImport[t] -= use;
                    unserved[t] -= use;
                    totalCost -= tariff[t] / 1000.0 * use;
                    totalCost += use * r.CostPerWh;
                }
            }

            return (gridImport, unserved, totalCost, baselineCost, finalToReplenish);
        }

        // Build the concrete per-CHESS schedule from each resource's allocations, merging
        // consecutive periods allocated to the same resource into a single window, then
        // consolidating across resources: an asset can be backed by more than one underlying
        // FlexResource (e.g. one matched via the AAS query's ForceDischarge template entry and
        // another via a different one), which otherwise surfaces as several separate, sometimes
        // time-overlapping, schedule entries for the same asset. MergeSequentialWindows folds any
        // windows for the same asset and status that are sequential or overlapping in time into a
        // single window, so each asset gets at most one schedule entry.
        private List<CHESSStatus> BuildSchedules(IEnumerable<FlexResource> resources, Double periodHours, String recurrence, Double anchorHour)
        {
            Dictionary<String, List<(IoT.Services.ChessStatus Window, Int32 StartPeriod, Int32 EndPeriod)>> windowsByAsset =
                new Dictionary<String, List<(IoT.Services.ChessStatus, Int32, Int32)>>();
            foreach (FlexResource r in resources)
            {
                if (r.Used <= 0) continue;
                r.Allocations.Sort((a, b) => a.Period.CompareTo(b.Period));

                List<(IoT.Services.ChessStatus Window, Int32 StartPeriod, Int32 EndPeriod)> windows;
                if (!windowsByAsset.TryGetValue(r.ChessId, out windows))
                    windowsByAsset[r.ChessId] = windows = new List<(IoT.Services.ChessStatus, Int32, Int32)>();

                Int32 runStart = r.Allocations[0].Period;
                Int32 runEnd = runStart;
                Double runWh = r.Allocations[0].Wh;
                for (Int32 i = 1; i < r.Allocations.Count; i++)
                {
                    var a = r.Allocations[i];
                    // A run that would otherwise span across midnight is split there instead of
                    // extended - same treatment as a genuine gap in periods - so a single window
                    // never has to represent "23:00 to 01:00" (starttime > endtime) with a
                    // "daily" recurrence, which is ambiguous about which calendar day each half
                    // belongs to. Splitting at the exact period boundary (rather than
                    // apportioning a merged window's Wh by time afterwards) keeps each half's
                    // capacity exactly what was actually allocated to those periods.
                    Boolean crossesMidnight = DayIndex(anchorHour, a.Period, periodHours) > DayIndex(anchorHour, runEnd, periodHours);
                    if (a.Period == runEnd + 1 && !crossesMidnight) { runEnd = a.Period; runWh += a.Wh; continue; }
                    windows.Add((BuildWindow(r.Entry, runStart, runEnd, runWh, periodHours, recurrence, anchorHour), runStart, runEnd));
                    runStart = a.Period; runEnd = a.Period; runWh = a.Wh;
                }
                windows.Add((BuildWindow(r.Entry, runStart, runEnd, runWh, periodHours, recurrence, anchorHour), runStart, runEnd));
            }

            List<CHESSStatus> schedules = new List<CHESSStatus>();
            foreach (var kv in windowsByAsset)
            {
                schedules.Add(new CHESSStatus { identifier = kv.Key, id = kv.Key, status = MergeSequentialWindows(kv.Value, periodHours, anchorHour).ToArray() });
            }
            return schedules;
        }

        private Int32 ParseMinutes(String hhmm)
        {
            Int32 h = Int32.Parse(hhmm.Substring(0, 2));
            Int32 m = Int32.Parse(hhmm.Substring(3, 2));
            return h * 60 + m;
        }

        // Folds windows that are adjacent or overlapping *in period-index terms* and share the
        // same status (e.g. two ForceDischarge windows contributed by different underlying
        // resources that both cover, say, period 5) into a single window spanning their combined
        // range, summing their Wh - so a caller never sees an asset fragmented across near-
        // duplicate windows just because the allocator drew on more than one underlying resource
        // to serve it.
        //
        // Must merge on period index, not on the windows' own already-formatted "HH:mm" strings:
        // those carry no notion of which day they fall on, so two windows that are actually ~24h
        // apart (e.g. one late in the horizon, one from right now) can land on wall-clock times
        // that happen to be adjacent purely by coincidence (the clock wrapping back around to
        // roughly the same hour) and get wrongly glued into one window spanning most of the day -
        // which is exactly what made a single merged display window look like it was discharging
        // far more than an asset's SOC could possibly supply in that span. Period index has no
        // such ambiguity, since it's a plain offset from "now", not a wall-clock reading.
        private List<IoT.Services.ChessStatus> MergeSequentialWindows(
            List<(IoT.Services.ChessStatus Window, Int32 StartPeriod, Int32 EndPeriod)> windows, Double periodHours, Double anchorHour)
        {
            List<IoT.Services.ChessStatus> merged = new List<IoT.Services.ChessStatus>();
            foreach (var group in windows.GroupBy(w => w.Window.status))
            {
                var sorted = group.OrderBy(w => w.StartPeriod).ToList();
                IoT.Services.ChessStatus current = null;
                Int32 currentStartPeriod = 0, currentEndPeriod = 0;
                Double currentWh = 0;
                foreach (var w in sorted)
                {
                    Double wh = Double.Parse(w.Window.capacity);
                    // Period-adjacent alone isn't enough: BuildSchedules already split its own runs
                    // at a day boundary (see its own crossesMidnight check), and merging straight
                    // back across that same boundary here would undo it - reintroducing exactly the
                    // "looks like one window discharging far more than SOC allows" display bug that
                    // split was added to fix.
                    Boolean crossesMidnight = current != null
                        && DayIndex(anchorHour, w.StartPeriod, periodHours) > DayIndex(anchorHour, currentEndPeriod, periodHours);
                    if (current != null && w.StartPeriod <= currentEndPeriod + 1 && !crossesMidnight)
                    {
                        currentEndPeriod = Math.Max(currentEndPeriod, w.EndPeriod);
                        currentWh += wh;
                        (Double startHour, Double endHour) = ComputeWindowHours(currentStartPeriod, currentEndPeriod, periodHours, anchorHour);
                        current.starttime = FormatHour(startHour);
                        current.endtime = FormatHour(endHour);
                        current.capacity = currentWh.ToString();
                        current.capacityEnd = currentWh;
                    }
                    else
                    {
                        if (current != null) merged.Add(current);
                        current = w.Window;
                        currentStartPeriod = w.StartPeriod;
                        currentEndPeriod = w.EndPeriod;
                        currentWh = wh;
                    }
                }
                if (current != null) merged.Add(current);
            }
            return merged.OrderBy(w => ParseMinutes(w.starttime)).ToList();
        }

        // Dispatch a computed schedule to each affected CHESS via the EMS adapter's
        // /status/{id} operation.
        private void DispatchSchedules(IEnumerable<CHESSStatus> schedules, String Authorization)
        {
            foreach (CHESSStatus schedule in schedules)
            {
                try
                {
                    String payload = JsonConvert.SerializeObject(schedule);
                    Console.WriteLine("Dispatching day-ahead schedule to " + schedule.id + " - " + payload);
                    Post("http://aasserver.default.svc/status/" + schedule.id, payload, Authorization);
                }
                catch (Exception ex)
                {
                    Console.WriteLine("Error dispatching day-ahead schedule to " + schedule.id + " - " + ex.ToString());
                }
            }
        }


        /// <summary>
        /// Compute a day-ahead schedule that keeps predicted grid import at or below a maximum
        /// power limit while minimising predicted cost, then dispatch it via the EMS adapter
        /// </summary>
        /// <remarks>
        /// Queries the EMS adapter's /current operation once for the day's available charge and
        /// discharge capacity (each priced per Wh via the existing degradation-cost model), then
        /// greedily shaves every period where forecast demand exceeds the limit using the
        /// cheapest available discharge capacity first, and replenishes the energy used during
        /// the cheapest-tariff periods that still have headroom under the limit. The resulting
        /// per-asset schedule is POSTed to the EMS adapter's /status/{id} operation for each
        /// affected CHESS (unless Dispatch is set to false). This deliberately omits the /status
        /// "limit" query parameter, since that arms the EMS adapter's real-time polling loop -
        /// a separate, single-instance-per-site concern from setting this day-ahead plan.
        /// </remarks>
        /// <param name="body"></param>
        /// <response code="200">Successfully computed the day-ahead schedule</response>
        /// <response code="400">Bad request</response>
        /// <response code="401">Unauthorized</response>
        /// <response code="422">Unprocessable entity</response>
        /// <response code="500">Internal server error</response>
        [HttpPost]
        [Route("/run/dayahead")]
        [Route("/opt/1.0.0/run/dayahead")]
        [Produces("application/json")]
        [Consumes("application/json")]
        [ValidateModelState]
        [SwaggerOperation("runDayAheadPost")]
        [SwaggerResponse(statusCode: 200, type: typeof(DayAheadResult), description: "Successfully computed the day-ahead schedule")]
        public virtual IActionResult runDayAheadPost([FromBody] DayAheadRequest body, [FromHeader] String Authorization)
        {


            if (body == null)
                return BadRequest();

            if (Authorization == null)
                return StatusCode(401);

            if (body.Demand == null || body.Tariff == null || body.Demand.Length == 0 || body.Demand.Length != body.Tariff.Length)
                return StatusCode(422, "Demand and Tariff must both be supplied and of equal, non-zero length");

            Double limit = 0;
            if (body.Limits != null)
                foreach (Limit l in body.Limits)
                    if (l.Name != null && l.Name.ToLower().Equals("maxpower"))
                        limit = l.Value;

            if (limit <= 0)
                return StatusCode(422, "A positive 'maxpower' entry must be supplied in Limits");

            Double periodHours = body.PeriodHours > 0 ? body.PeriodHours : 1;
            Int32 periods = body.Demand.Length;
            String recurrence = String.IsNullOrEmpty(body.Recurrence) ? "daily" : body.Recurrence;
            String objective = (body.Options != null && body.Options.Length > 0 && body.Options[0].objective != null) ? body.Options[0].objective : "mincost";
            String option = (body.Options != null && body.Options.Length > 0 && body.Options[0].option != null) ? body.Options[0].option : "dayahead";

            // Period 0 is anchored to right now (or the caller-supplied PlanStart) rather than
            // always midnight - see DayAheadRequest.PlanStart and BuildWindow's wraparound.
            DateTime planStart = body.PlanStart ?? DateTime.UtcNow;
            Double anchorHour = planStart.TimeOfDay.TotalHours;

            // 1) Query the EMS adapter once for the day's available charge and discharge
            //    capacity. This reuses the /current contract already used by /run - the query
            //    is shaped as an OptionIn, whose extra Objective/Option fields the EMS
            //    adapter's CHESS binder simply ignores.
            

            CHESSStatus[] css;
            try
            {
                String chessJson = Post("http://emsadapter.default.svc/current", JsonConvert.SerializeObject(body.Options[0]), Authorization);
                css = JsonConvert.DeserializeObject<CHESSStatus[]>(chessJson) ?? Array.Empty<CHESSStatus>();
            }
            catch (Exception ex)
            {
                Console.WriteLine("Error getting available flexibility from EMS adapter - " + ex.ToString());
                css = Array.Empty<CHESSStatus>();
            }

            // 2) Flatten into individually dispatchable resources, cheapest cost-per-Wh first -
            //    skipping any CHESS id the caller has marked unavailable for this run (e.g. a
            //    "re-run excluding selected" risk-scenario comparison).
            //
            //    A single physical asset can match more than one template row and so report more
            //    than one status entry for the same direction (e.g. two "Discharge" entries for
            //    the same chess.id) - treating each as an independently dispatchable FlexResource
            //    would let the scheduler draw up to two capacityMax/powerMax ceilings from one
            //    asset in the same interval, which isn't physically possible. So entries are
            //    deduped down to one FlexResource per asset per direction first, keeping whichever
            //    matched entry is most relevant right now: the window that's currently active, or
            //    - if none is - whichever started most recently (all times UTC, compared purely as
            //    hour-of-day since these daily-recurring windows carry no date of their own).
            HashSet<String> unavailableChessIds = new HashSet<String>(
                (body.UnavailableChessIds ?? Array.Empty<String>()).Where(id => id != null),
                StringComparer.OrdinalIgnoreCase);

     
            List<FlexResource> dischargeResources = new List<FlexResource>();
            List<FlexResource> chargeResources = new List<FlexResource>();
            // Curtailment (e.g. an EV charger slowing/pausing its own load) directly reduces
            // demand, the same way discharge does - but unlike discharge it isn't drawn from any
            // stored energy, so it's kept out of the charge/discharge balance entirely and only
            // brought in as a last resort, after shave+replenish, for whatever's still unserved.
            List<FlexResource> curtailResources = new List<FlexResource>();


            foreach (CHESSStatus chess in css)
            {
                if (chess.status == null || unavailableChessIds.Contains(chess.id)) continue;
                foreach (IoT.Services.ChessStatus entry in chess.status)
                {
  
                    String direction = entry.status?.ToLower() ?? "";
                    // Real CHESS status values are things like "ForceCharge"/"ForceDischarge", not
                    // literally "charge"/"discharge" - check "discharge" first (it's also a
                    // substring match for "charge") so a ForceDischarge window is never
                    // misclassified as a charge resource just because its exact text isn't "discharge".
                    Boolean isDischarge = direction.Contains("discharge");
                    Boolean isCharge = !isDischarge && direction.Contains("charge");
                    if (isDischarge || isCharge) {
                        Double soc = Double.Parse(chess.currentStatus)/100;

                        Console.WriteLine("Got a chess status " + chess.id + " " + soc);
                        if (isCharge)
                            soc = 1-soc;
                        FlexResource r = new FlexResource
                        {
                            ChessId = chess.id,
                            Entry = entry,
                            Capacity = entry.capacityMax,
                            Remaining = entry.capacityMax,
                            InitialWh = entry.capacityMax * soc,
                            CostPerWh = CostPerWh(entry),
                            PowerMax = entry.powerMax,
                            IsDischarge = isDischarge
                        };
                        if (isDischarge)
                            dischargeResources.Add(r);
                        else
                            chargeResources.Add(r);

                    }
                    else
                    {
                        Double cap = Double.Parse(entry.capacity);

                        if (cap > 0)
                        {
                            Console.WriteLine("Capacity " + cap);
                            FlexResource r = new FlexResource
                            {
                                ChessId = chess.id,
                                Entry = entry,
                                Capacity = cap,
                                Remaining = cap,
                                CostPerWh = CostPerWh(entry),
                                PowerMax = entry.powerMax,
                                IsDischarge = true,
                                IsCurtailment = true,
                                // Curtailment is an immediate demand-response action (e.g. "pause
                                // this EV charger now"), not something that can be pre-committed to
                                // for an arbitrary future hour of the day-ahead plan - by the time
                                // that hour arrives, the decision needs to be made fresh against
                                // then-current conditions. So it's only ever eligible for period 0,
                                // the interval immediately following planStart/"now" (see anchorHour
                                // above). Every later period must cover its own deficit from
                                // discharge instead.
                                EligibleStart = 0,
                                EligibleEnd = 0
                            };
                            curtailResources.Add(r);
                        }
                    }
                }
            }
            dischargeResources = dischargeResources.OrderBy(r => r.CostPerWh).ToList();
            chargeResources = chargeResources.OrderBy(r => r.CostPerWh).ToList();
            curtailResources = curtailResources.OrderBy(r => r.CostPerWh).ToList();


            // 3) Shave every period where forecast demand exceeds the (actual, caller-specified)
            //    limit using the cheapest available discharge capacity first, then replenish the
            //    energy used during the cheapest-tariff periods that still have headroom under the
            //    limit, then curtail whatever's still unserved using the cheapest available
            //    curtailment capacity.
            //
            // This used to be wrapped in a loop that artificially lowered `limit` well below what
            // the caller actually configured, repeatedly, keeping whichever lower (fictitious)
            // limit produced the lowest total cost - a crude way to use cheap flexibility beyond
            // the strict minimum needed to respect the real limit. But the shave phase has no cost
            // check at all (it's a hard "stay under the limit" requirement, not a cost decision),
            // so pushing the limit artificially low just forces unconditional discharge in periods
            // that were never actually expensive - sometimes cheaper than the resource's own
            // CostPerWh - burning through a SOC-tracked asset's limited trajectory capacity on
            // low-value forced shaving instead of preserving it for genuine high-tariff arbitrage,
            // which erodes real savings even when TotalCost looks monotonically non-increasing
            // across iterations. Running once, at the real limit, guarantees every available
            // resource is actually considered on its own cost merits.
            var allocation = AllocateDayAhead(body.Demand, body.Tariff, periodHours, limit, dischargeResources, chargeResources, curtailResources, body.BalanceAssets);
            // 4) Build the concrete per-CHESS schedule from the allocations above, merging
            //    consecutive periods allocated to the same resource into a single window.
            List<CHESSStatus> schedules = BuildSchedules(dischargeResources.Concat(chargeResources).Concat(curtailResources), periodHours, recurrence, anchorHour);

            // 5) Dispatch the resulting schedule to each CHESS via the EMS adapter.
            if (body.Dispatch)
                DispatchSchedules(schedules, Authorization);

            DayAheadPeriod[] periodsOut = new DayAheadPeriod[periods];
            for (Int32 t = 0; t < periods; t++)
                periodsOut[t] = new DayAheadPeriod
                {
                    Period = t,
                    Demand = body.Demand[t],
                    GridImport = allocation.GridImport[t] / periodHours,
                    Unserved = allocation.Unserved[t] / periodHours,
                    Tariff = body.Tariff[t],
                    Cost = body.Tariff[t] / 1000.0 * allocation.GridImport[t]
                };



            DayAheadResult resultOut = new DayAheadResult
            {
                Objective = objective,
                Limit = limit,
                PredictedCost = allocation.TotalCost,
                BaselineCost = allocation.BaselineCost,
                UnservedEnergy = allocation.Unserved.Sum(),
                UnreplenishedEnergy = Math.Max(0, allocation.ToReplenish),
                PeriodHours = periodHours,
                Periods = periodsOut,
                Schedules = schedules.ToArray(),
                PlanStart = planStart
            };

            Console.WriteLine("Day-ahead schedule computed - predicted cost " + allocation.TotalCost + " vs baseline " + allocation.BaselineCost + " limit " + limit);

            return Json(resultOut);
        }
    }
}
